use super::{Platform, SystemChain};
use crate::sign::certs::Cert;
use crate::sign::{KeyKind, Trust, keys};
use std::ffi::c_void;
use std::path::PathBuf;
use windows::Win32::Foundation::{
  CERT_E_CHAINING, CERT_E_EXPIRED, CERT_E_REVOKED, CERT_E_UNTRUSTEDROOT, CRYPT_E_NO_KEY_PROPERTY, CRYPT_E_REVOKED, FILETIME, NTE_BAD_KEYSET, NTE_USER_CANCELLED, SCARD_W_CANCELLED_BY_USER,
  TRUST_E_EXPLICIT_DISTRUST,
};
use windows::Win32::Security::Cryptography::*;
use windows::core::{BOOL, HRESULT, PCWSTR, w};

pub struct Windows;

impl Platform for Windows {
  fn font_dirs() -> Vec<PathBuf> {
    let windows = std::env::var("WINDIR").unwrap_or_else(|_| "C:\\Windows".into());
    let mut dirs = vec![PathBuf::from(windows).join("Fonts")];
    // Fonts installed for one user only.
    if let Ok(local) = std::env::var("LOCALAPPDATA") {
      dirs.push(PathBuf::from(local).join("Microsoft").join("Windows").join("Fonts"));
    }
    dirs
  }

  fn in_use_elsewhere(error: &std::io::Error) -> bool {
    // Sharing violation, lock violation, and a file another program has mapped into memory.
    matches!(error.raw_os_error(), Some(32 | 33 | 1224))
  }

  fn store_certificates() -> Vec<Vec<u8>> {
    let mut all = Vec::new();
    if let Some(store) = Store::of_user(w!("MY")) {
      store.find(|context, der| {
        // A certificate whose private key the system knows of says so in this property. Asking does not touch the key.
        let mut size = 0u32;
        // SAFETY: 'context' is a live certificate of the open store; only the size of the property is asked for.
        if unsafe { CertGetCertificateContextProperty(context, CERT_KEY_PROV_INFO_PROP_ID, None, &mut size) }.is_ok() {
          all.push(der.to_vec());
        }
        false
      });
    }
    all
  }

  fn store_sign(certificate: &[u8], kind: KeyKind, digest: &[u8; 32]) -> Result<Vec<u8>, String> {
    let store = Store::of_user(w!("MY")).ok_or("The system's certificate store could not be opened")?;
    let context = store.find(|_, der| der == certificate).ok_or("That certificate is no longer in the system's certificate store")?;
    let (mut handle, mut spec, mut ours) = (HCRYPTPROV_OR_NCRYPT_KEY_HANDLE(0), CERT_KEY_SPEC(0), BOOL(0));
    // The key is opened where it is kept: nothing of it is read out. A key on a smart card makes the system ask for the card and its PIN.
    // SAFETY: 'context' lives until the end of this function, and the three results are written to locals.
    unsafe { CryptAcquireCertificatePrivateKey(context.0, CRYPT_ACQUIRE_PREFER_NCRYPT_KEY_FLAG, None, &mut handle, Some(&mut spec), Some(&mut ours)) }.map_err(|e| key_problem(&e))?;
    let modern = spec == CERT_NCRYPT_KEY_SPEC;
    let signature = if modern { ncrypt_sign(NCRYPT_KEY_HANDLE(handle.0), kind, digest) } else { legacy_sign(handle.0, spec, kind, digest) };
    if ours.as_bool() {
      // SAFETY: the system said the handle is ours to free, by the call that matches its kind; it is not used again.
      unsafe {
        if modern {
          let _ = NCryptFreeObject(NCRYPT_HANDLE(handle.0));
        } else {
          let _ = CryptReleaseContext(handle.0, 0);
        }
      }
    }
    signature
  }

  fn system_chain(chain: &[Vec<u8>], at: i64) -> SystemChain {
    const HOW: &str = "This is the judgement of Windows, from the certificates in the signature and those this computer has; none were fetched from the network.";
    let unknown = |why: &str| SystemChain { certificates: Vec::new(), trust: Trust::Unknown, detail: format!("Whether this computer trusts the certificate could not be checked: {why}.") };
    let Some(first) = chain.first() else { return unknown("there is no certificate") };
    // The other certificates go into a store that exists in memory only, for Windows to find issuers in.
    // SAFETY: a new memory store takes no parameters; it is closed when 'others' is dropped.
    let Ok(others) = unsafe { CertOpenStore(CERT_STORE_PROV_MEMORY, CERT_QUERY_ENCODING_TYPE(0), None, CERT_STORE_CREATE_NEW_FLAG, None) }.map(Store) else {
      return unknown("Windows gave no room to work in");
    };
    for der in &chain[1..] {
      // SAFETY: 'der' is a slice that outlives the call, which copies it. A certificate Windows cannot read is left out.
      let _ = unsafe { CertAddEncodedCertificateToStore(Some(others.0), X509_ASN_ENCODING, der, CERT_STORE_ADD_ALWAYS, None) };
    }
    // SAFETY: the slice outlives the call, which copies it; null comes back for what Windows cannot read.
    let leaf = unsafe { CertCreateCertificateContext(X509_ASN_ENCODING, first) };
    if leaf.is_null() {
      return unknown("Windows could not read the certificate");
    }
    let leaf = Context(leaf);
    let parameters = CERT_CHAIN_PARA { cbSize: size_of::<CERT_CHAIN_PARA>() as u32, ..Default::default() };
    // Windows counts time in 100-nanosecond steps from the year 1601.
    let ticks = (at.max(0) as u64 + 11_644_473_600) * 10_000_000;
    let time = FILETIME { dwLowDateTime: ticks as u32, dwHighDateTime: (ticks >> 32) as u32 };
    let mut built: *mut CERT_CHAIN_CONTEXT = std::ptr::null_mut();
    // No revocation flag is given, so revocation is not checked; and missing issuers are not fetched from addresses inside certificates.
    // SAFETY: every pointer is to a live local or guard; the result is freed by 'Chain'.
    let made = unsafe { CertGetCertificateChain(None, leaf.0, Some(&time), Some(others.0), &parameters, CERT_CHAIN_DISABLE_AIA, None, &mut built) };
    if made.is_err() || built.is_null() {
      return unknown("Windows could not follow the certificate to its issuers");
    }
    let built = Chain(built);
    // SAFETY: Windows filled the chain context; its arrays hold as many entries as their counts say, each a live certificate until the chain is freed.
    let certificates: Vec<Vec<u8>> = unsafe {
      let context = &*built.0;
      if context.cChain == 0 || context.rgpChain.is_null() {
        Vec::new()
      } else {
        let simple = &**context.rgpChain;
        (0..simple.cElement as usize).map(|i| encoded((**simple.rgpElement.add(i)).pCertContext).to_vec()).collect()
      }
    };
    let policy = CERT_CHAIN_POLICY_PARA { cbSize: size_of::<CERT_CHAIN_POLICY_PARA>() as u32, ..Default::default() };
    let mut status = CERT_CHAIN_POLICY_STATUS { cbSize: size_of::<CERT_CHAIN_POLICY_STATUS>() as u32, ..Default::default() };
    // SAFETY: the chain is live, and the two structures are locals that state their own size.
    if !unsafe { CertVerifyCertificateChainPolicy(CERT_CHAIN_POLICY_BASE, built.0, &policy, &mut status) }.as_bool() {
      return unknown("Windows could not judge the chain of certificates");
    }
    let top = certificates.last().and_then(|der| Cert::parse(der).ok());
    let top_name = top.as_ref().map(Cert::name).unwrap_or_else(|| "an authority".into());
    let alone = certificates.len() < 2;
    let code = HRESULT(status.dwError as i32);
    let (trust, found) = if status.dwError == 0 {
      (Trust::Trusted, if alone { "The certificate is itself among those this computer trusts.".to_string() } else { format!("The certificate leads to {top_name}, an authority this computer trusts.") })
    } else if code == CERT_E_UNTRUSTEDROOT {
      let found = if alone { "The certificate is self-signed (issued by its own holder) and is not among those this computer trusts.".to_string() } else { format!("The certificate leads to {top_name}, which this computer does not trust.") };
      (Trust::Untrusted, found)
    } else if code == CERT_E_CHAINING {
      let issuer = top.as_ref().map(Cert::issuer_text).unwrap_or_default();
      (Trust::Untrusted, format!("The certificate leads to no authority: the certificate of its issuer ({issuer}) is neither in the signature nor on this computer."))
    } else if code == CERT_E_EXPIRED {
      (Trust::Expired, "A certificate in the chain was not valid at that time.".to_string())
    } else if code == CERT_E_REVOKED || code == CRYPT_E_REVOKED {
      (Trust::Revoked, "A certificate in the chain was withdrawn by its issuer, as far as this computer already knows.".to_string())
    } else if code == TRUST_E_EXPLICIT_DISTRUST {
      (Trust::Untrusted, "A certificate in the chain is marked on this computer as not to be trusted.".to_string())
    } else {
      (Trust::Untrusted, format!("Windows does not accept the chain of certificates: {}", code.message().trim()))
    };
    SystemChain { certificates, trust, detail: format!("{found} {HOW}") }
  }
}

/// An open certificate store, closed when dropped.
struct Store(HCERTSTORE);

impl Store {
  /// One of the current user's stores by name, for reading only: "MY" is the personal store.
  fn of_user(name: PCWSTR) -> Option<Store> {
    let flags = CERT_OPEN_STORE_FLAGS(CERT_SYSTEM_STORE_CURRENT_USER) | CERT_STORE_READONLY_FLAG | CERT_STORE_OPEN_EXISTING_FLAG;
    // SAFETY: 'name' is a constant string ending in zero, which is what this kind of store takes as its parameter.
    unsafe { CertOpenStore(CERT_STORE_PROV_SYSTEM_W, CERT_QUERY_ENCODING_TYPE(0), None, flags, Some(name.as_ptr() as *const c_void)) }.ok().map(Store)
  }

  /// Go through the certificates until 'wanted' says yes to one, which is handed back.
  fn find(&self, mut wanted: impl FnMut(*const CERT_CONTEXT, &[u8]) -> bool) -> Option<Context> {
    let mut current: *const CERT_CONTEXT = std::ptr::null();
    loop {
      // SAFETY: the store is open. Each call frees the certificate passed in and gives the next, so one is only used until the following call.
      current = unsafe { CertEnumCertificatesInStore(self.0, (!current.is_null()).then_some(current)) };
      if current.is_null() {
        return None;
      }
      // SAFETY: 'current' is live until the next call above; the bytes are not kept beyond 'wanted'.
      if wanted(current, unsafe { encoded(current) }) {
        return Some(Context(current));
      }
    }
  }
}

impl Drop for Store {
  fn drop(&mut self) {
    // SAFETY: the handle came from CertOpenStore and is closed once.
    let _ = unsafe { CertCloseStore(Some(self.0), 0) };
  }
}

/// A certificate as Windows holds it, freed when dropped.
struct Context(*const CERT_CONTEXT);

impl Drop for Context {
  fn drop(&mut self) {
    // SAFETY: the pointer is a live certificate context that this owns.
    let _ = unsafe { CertFreeCertificateContext(Some(self.0)) };
  }
}

/// A chain as Windows built it, freed when dropped.
struct Chain(*mut CERT_CHAIN_CONTEXT);

impl Drop for Chain {
  fn drop(&mut self) {
    // SAFETY: the pointer came from CertGetCertificateChain and is freed once.
    unsafe { CertFreeCertificateChain(self.0) };
  }
}

/// A certificate's DER bytes.
///
/// SAFETY: 'context' must be a live certificate context, and the bytes may be used only while it is.
unsafe fn encoded<'a>(context: *const CERT_CONTEXT) -> &'a [u8] {
  unsafe { std::slice::from_raw_parts((*context).pbCertEncoded, (*context).cbCertEncoded as usize) }
}

/// Why a key could not be used, in words.
fn key_problem(error: &windows::core::Error) -> String {
  let code = error.code();
  // The last is "cancelled" as plain Windows errors say it.
  if code == NTE_USER_CANCELLED || code == SCARD_W_CANCELLED_BY_USER || code == HRESULT(0x800704C7_u32 as i32) {
    "Signing was cancelled".into()
  } else if code == NTE_BAD_KEYSET || code == CRYPT_E_NO_KEY_PROPERTY {
    "The private key of this certificate could not be found. If it is on a smart card or a token, connect it and try again.".into()
  } else {
    format!("The system could not sign with this certificate's key: {}", error.message().trim())
  }
}

/// Sign with a key held by a key storage provider (CNG): software keys, smart cards, tokens.
fn ncrypt_sign(key: NCRYPT_KEY_HANDLE, kind: KeyKind, digest: &[u8; 32]) -> Result<Vec<u8>, String> {
  // RSA signatures say which digest they are over; ECDSA takes the digest as it is.
  let padding = BCRYPT_PKCS1_PADDING_INFO { pszAlgId: BCRYPT_SHA256_ALGORITHM };
  let (info, flags) = match kind {
    KeyKind::Rsa => (Some(&padding as *const BCRYPT_PKCS1_PADDING_INFO as *const c_void), NCRYPT_PAD_PKCS1_FLAG),
    KeyKind::Ecdsa => (None, NCRYPT_FLAGS(0)),
  };
  let mut size = 0u32;
  // SAFETY: 'key' is a live key handle, 'padding' outlives both calls, and the second call writes at most the size the first one gave.
  let signature = unsafe {
    NCryptSignHash(key, info, digest, None, &mut size, flags).and_then(|_| {
      let mut signature = vec![0u8; size as usize];
      NCryptSignHash(key, info, digest, Some(&mut signature), &mut size, flags)?;
      signature.truncate(size as usize);
      Ok(signature)
    })
  }
  .map_err(|e| key_problem(&e))?;
  Ok(match kind {
    KeyKind::Rsa => signature,
    // Windows gives the signature's two numbers side by side.
    KeyKind::Ecdsa => keys::ecdsa_to_der(&signature),
  })
}

/// Sign with a key held by one of the older providers (CryptoAPI), for certificates that only those can serve.
fn legacy_sign(provider: usize, spec: CERT_KEY_SPEC, kind: KeyKind, digest: &[u8; 32]) -> Result<Vec<u8>, String> {
  let too_old = || "The program that keeps this certificate's key cannot make SHA-256 signatures. The certificate would have to be moved to a newer key store.".to_string();
  if kind != KeyKind::Rsa {
    return Err(too_old());
  }
  let mut hash = 0usize;
  // SAFETY: 'provider' is the live handle just acquired; the hash object made here is destroyed below.
  unsafe { CryptCreateHash(provider, CALG_SHA_256, 0, 0, &mut hash) }.map_err(|_| too_old())?;
  // SAFETY: the digest is the 32 bytes a SHA-256 hash object holds; the second signing call writes at most the size the first one gave.
  let signature = unsafe {
    CryptSetHashParam(hash, HP_HASHVAL, digest.as_ptr(), 0).and_then(|_| {
      let mut size = 0u32;
      CryptSignHashW(hash, spec.0, PCWSTR::null(), 0, None, &mut size)?;
      let mut signature = vec![0u8; size as usize];
      CryptSignHashW(hash, spec.0, PCWSTR::null(), 0, Some(signature.as_mut_ptr()), &mut size)?;
      signature.truncate(size as usize);
      // These providers write the number backwards.
      signature.reverse();
      Ok(signature)
    })
  };
  // SAFETY: the hash object was made above and is not used again.
  let _ = unsafe { CryptDestroyHash(hash) };
  signature.map_err(|e| key_problem(&e))
}

#[cfg(test)]
mod tests {
  use super::*;
  use crate::sign::certs::{self, CertSpec};
  use crate::sign::keys::{Hash, MemoryKey};
  use crate::sign::{NewKey, Signer, ber, cms, time, verify};

  /// A key made in the system's software key store for the length of a test: it has no name, so it is never saved.
  struct Ephemeral(NCRYPT_KEY_HANDLE, KeyKind);

  impl Ephemeral {
    fn new(kind: KeyKind) -> Ephemeral {
      // SAFETY: each handle is used only after the call that made it succeeded. The key is given no name, which is what keeps it out of storage.
      unsafe {
        let mut provider = NCRYPT_PROV_HANDLE(0);
        NCryptOpenStorageProvider(&mut provider, MS_KEY_STORAGE_PROVIDER, 0).unwrap();
        let mut key = NCRYPT_KEY_HANDLE(0);
        let algorithm = if kind == KeyKind::Rsa { NCRYPT_RSA_ALGORITHM } else { NCRYPT_ECDSA_P256_ALGORITHM };
        NCryptCreatePersistedKey(provider, &mut key, algorithm, PCWSTR::null(), CERT_KEY_SPEC(0), NCRYPT_FLAGS(0)).unwrap();
        if kind == KeyKind::Rsa {
          NCryptSetProperty(NCRYPT_HANDLE(key.0), NCRYPT_LENGTH_PROPERTY, &2048u32.to_le_bytes(), NCRYPT_FLAGS(0)).unwrap();
        }
        NCryptFinalizeKey(key, NCRYPT_FLAGS(0)).unwrap();
        let _ = NCryptFreeObject(NCRYPT_HANDLE(provider.0));
        Ephemeral(key, kind)
      }
    }

    /// The public key as certificates carry it.
    fn public(&self) -> Vec<u8> {
      let kind = if self.1 == KeyKind::Rsa { BCRYPT_RSAPUBLIC_BLOB } else { BCRYPT_ECCPUBLIC_BLOB };
      let mut size = 0u32;
      // SAFETY: the key is live; the second call writes at most the size the first one gave.
      let blob = unsafe {
        NCryptExportKey(self.0, None, kind, None, None, &mut size, NCRYPT_FLAGS(0)).unwrap();
        let mut blob = vec![0u8; size as usize];
        NCryptExportKey(self.0, None, kind, None, Some(&mut blob), &mut size, NCRYPT_FLAGS(0)).unwrap();
        blob
      };
      let word = |at: usize| u32::from_le_bytes(blob[at..at + 4].try_into().unwrap()) as usize;
      if self.1 == KeyKind::Rsa {
        // Six numbers, then the exponent and the modulus.
        let (exponent, modulus) = (word(8), word(12));
        let key = ber::sequence(&[&ber::number(&blob[24 + exponent..24 + exponent + modulus]), &ber::number(&blob[24..24 + exponent])]);
        ber::sequence(&[&ber::algorithm(keys::RSA, true), &ber::bits(&key)])
      } else {
        // Two numbers, then the point's two coordinates.
        let point = [&[4u8][..], &blob[8..8 + 2 * word(4)]].concat();
        ber::sequence(&[&ber::sequence(&[&ber::oid(keys::EC_KEY), &ber::oid("1.2.840.10045.3.1.7")]), &ber::bits(&point)])
      }
    }
  }

  impl Drop for Ephemeral {
    fn drop(&mut self) {
      // SAFETY: the handle is this key's own and is freed once; a key without a name is gone with its handle.
      let _ = unsafe { NCryptFreeObject(NCRYPT_HANDLE(self.0.0)) };
    }
  }

  impl Signer for Ephemeral {
    fn kind(&self) -> KeyKind {
      self.1
    }
    fn sign_sha256(&self, digest: &[u8; 32]) -> Result<Vec<u8>, String> {
      ncrypt_sign(self.0, self.1, digest)
    }
  }

  fn self_signed(spki: &[u8], signer: &dyn Signer) -> Cert {
    let now = time::now();
    let spec = CertSpec {
      subject: &certs::name(&[("2.5.4.3", "Key In The System")]),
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

  /// The signing path a store certificate takes, short of finding the key by its certificate: a key that stays
  /// in the system's key store signs, and the signature checks with the pure code.
  #[test]
  fn a_key_kept_by_the_system_signs() {
    for kind in [KeyKind::Rsa, KeyKind::Ecdsa] {
      let key = Ephemeral::new(kind);
      let certificate = self_signed(&key.public(), &key);
      assert_eq!(certificate.signed_by(&certificate), Some(true), "{kind:?}: the certificate's own signature");
      let document = b"what is signed";
      let signature = cms::sign(&keys::sha256(document), &key, std::slice::from_ref(&certificate)).unwrap().to_der();
      let core = verify::check_cms(&signature, Some(&|hash: Hash| Ok(hash.digest(document)))).unwrap();
      assert!(core.intact(), "{kind:?}");
      println!("{kind:?}: {}", core.words);
    }
  }

  #[test]
  fn windows_does_not_trust_a_certificate_made_here() {
    let key = MemoryKey::generate(NewKey::P256).unwrap();
    let certificate = self_signed(&key.public_key().unwrap(), &key);
    let answer = Windows::system_chain(&[certificate.der.clone()], time::now());
    println!("{}", answer.detail);
    assert_eq!(answer.trust, Trust::Untrusted);
    assert_eq!(answer.certificates, vec![certificate.der]);
  }

  /// Reads the system's own trusted authorities (nothing is changed): each is read by the pure code, and
  /// Windows says of one of its own that it is trusted.
  #[test]
  fn windows_trusts_its_own_authorities() {
    let now = time::now();
    let mut roots = Vec::new();
    Store::of_user(w!("ROOT")).expect("the store of trusted authorities").find(|_, der| {
      roots.push(der.to_vec());
      false
    });
    let read: Vec<Cert> = roots.iter().filter_map(|der| Cert::parse(der).ok()).collect();
    let own = read.iter().filter(|cert| cert.self_issued() && cert.signed_by(cert) == Some(true)).count();
    let wrong = read.iter().filter(|cert| cert.self_issued() && cert.signed_by(cert) == Some(false)).count();
    println!("{} trusted authorities, {} read, {own} of them with a signature of their own that checks, {wrong} with one that does not, the rest of a kind not checked here", roots.len(), read.len());
    assert_eq!(wrong, 0);
    assert_eq!(read.len(), roots.len());
    assert!(own * 10 >= read.len() * 8, "most authorities' own signatures should check");
    let current = read.iter().find(|cert| cert.valid_at(now) && cert.self_issued()).expect("an authority that is valid today");
    let answer = Windows::system_chain(&[current.der.clone()], now);
    println!("{}: {}", current.name(), answer.detail);
    assert_eq!(answer.trust, Trust::Trusted);
  }

  /// A junction needs no special right to make, unlike a symbolic link.
  #[test]
  fn writing_into_folders_does_not_follow_a_link_out_of_the_chosen_one() {
    let folder = |name: &str| {
      let folder = std::env::temp_dir().join(format!("pdfed-{name}-{}", std::process::id()));
      std::fs::create_dir_all(&folder).unwrap();
      folder
    };
    let (root, outside) = (folder("link"), folder("outside"));
    let link = root.join("away");
    let made = std::process::Command::new("cmd").args(["/C", "mklink", "/J"]).arg(&link).arg(&outside).output().unwrap();
    assert!(made.status.success());
    assert!(crate::files::folder_below(&root, &["away".to_string()]).is_err());
    assert!(crate::files::folder_below(&root, &["away".to_string(), "deeper".to_string()]).is_err());
    assert_eq!(std::fs::read_dir(&outside).unwrap().count(), 0);
    std::fs::remove_dir(&link).unwrap();
    std::fs::remove_dir_all(&root).unwrap();
    std::fs::remove_dir_all(&outside).unwrap();
  }

  /// Reads the personal store (nothing is changed) and says what is there.
  #[test]
  fn the_personal_store_can_be_listed() {
    let found = Windows::store_certificates();
    for der in &found {
      let certificate = Cert::parse(der).expect("a certificate from the store");
      println!("{} ({:?}) {:?}", certificate.subject_text(), certificate.key_kind(), certificate.warnings(time::now()));
    }
    println!("{} certificates with a private key", found.len());
  }

  /// Signs with the first usable certificate of the personal store. It changes nothing in the store, but
  /// it uses a real key and may ask for a PIN, so it runs only when asked for: cargo test -- --ignored
  #[test]
  #[ignore]
  fn a_store_certificate_signs() {
    let found = Windows::store_certificates();
    let (certificate, kind) = found.iter().filter_map(|der| Cert::parse(der).ok()).find_map(|cert| cert.key_kind().map(|kind| (cert, kind))).expect("a certificate with a key of a kind that can sign");
    let document = b"what is signed";
    let signer = crate::platform::StoreSigner { certificate: certificate.der.clone(), kind };
    let signature = cms::sign(&keys::sha256(document), &signer, std::slice::from_ref(&certificate)).unwrap().to_der();
    assert!(verify::check_cms(&signature, Some(&|hash: Hash| Ok(hash.digest(document)))).unwrap().intact());
    println!("signed with {}", certificate.subject_text());
  }
}
