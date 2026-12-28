//! Identities in files: reading a .pfx or .p12, and writing one.

use p12_keystore::error::Error;
use p12_keystore::{Certificate, EncryptionAlgorithm, KeyStore, KeyStoreEntry, MacAlgorithm, Pkcs12Archive, PrivateKey, PrivateKeyChain};

use super::ber::Res;
use super::certs::{self, Cert, CertSpec};
use super::keys::MemoryKey;
use super::NewIdentity;

/// A certificate with its private key in memory, and the certificates above it.
pub struct Opened {
  pub key: MemoryKey,
  /// The identity's own certificate first.
  pub chain: Vec<Cert>,
}

/// Says whose it is and nothing of the key.
impl std::fmt::Debug for Opened {
  fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
    write!(f, "Opened({})", self.chain.first().map(Cert::subject_text).unwrap_or_default())
  }
}

/// Read an identity from a .pfx or .p12 file's bytes.
///
/// What can be read is what the p12-keystore crate reads: files protected
/// with AES (PBES2 with PBKDF2 or scrypt) as programs write them today, and
/// the older triple-DES and 40-bit RC2 protections, with a SHA-1 or SHA-2
/// integrity check. Not read: RC4 and other old ciphers, files whose
/// integrity check is PBMAC1, and private keys other than RSA and P-256.
pub fn read(data: &[u8], password: &str) -> Res<Opened> {
  let archive = Pkcs12Archive::from_pkcs12(data, password).map_err(|error| match error {
    Error::MacError(_) | Error::UnpadError | Error::Pkcs5Error(_) => "The password is not correct for this file".to_string(),
    Error::UnsupportedEncryptionScheme | Error::UnsupportedMacAlgorithm => {
      "This version cannot read the protection of this file. It can read files with AES, triple DES or 40-bit RC2 protection. Export the certificate again with AES protection.".to_string()
    }
    Error::InvalidPrivateKey => "The program cannot read the private key in this file".to_string(),
    _ => "The program cannot read this file as a certificate file (.pfx or .p12), or the file is damaged".to_string(),
  })?;
  let certificates: Vec<Cert> = archive.certs.iter().filter_map(|bag| Cert::parse(bag.cert.as_der()).ok()).collect();
  if archive.keys.is_empty() {
    return Err("This file has no private key, so you cannot sign with it".into());
  }
  // The key's certificate is the one with the same public key.
  let mut problem = "This file has no certificate for its private key".to_string();
  for bag in &archive.keys {
    let key = match MemoryKey::from_pkcs8(bag.key.as_der()) {
      Ok(key) => key,
      Err(why) => {
        problem = format!("The program cannot use this file: {why}");
        continue;
      }
    };
    let public = key.public_key()?;
    let Some(own) = certificates.iter().find(|cert| cert.spki == public) else { continue };
    let mut chain = vec![own.clone()];
    while chain.len() < 12 {
      let top = chain.last().unwrap();
      if top.self_issued() {
        break;
      }
      match certificates.iter().find(|cert| cert.subject == top.issuer && !chain.iter().any(|have| have.der == cert.der)) {
        Some(issuer) => chain.push(issuer.clone()),
        None => break,
      }
    }
    return Ok(Opened { key, chain });
  }
  Err(problem)
}

/// Write an identity as a password-protected .pfx: AES-256 with PBKDF2
/// (SHA-256), and an HMAC-SHA-256 integrity check.
pub fn write(identity: &Opened, password: &str) -> Res<Vec<u8>> {
  let failed = |_| "The program cannot create the certificate file".to_string();
  let own = identity.chain.first().ok_or("There is no certificate to write")?;
  let key = identity.key.to_pkcs8()?;
  let certificates = identity.chain.iter().map(|cert| Certificate::from_der(&cert.der)).collect::<Result<Vec<_>, _>>().map_err(failed)?;
  let id = super::keys::Hash::Sha1.digest(&own.der);
  let chain = PrivateKeyChain::new(id, PrivateKey::from_der(&key).map_err(failed)?, certificates);
  let mut store = KeyStore::new();
  store.add_entry(&own.name(), KeyStoreEntry::PrivateKeyChain(chain));
  store.writer(password).encryption_algorithm(EncryptionAlgorithm::PbeWithHmacSha256AndAes256).mac_algorithm(MacAlgorithm::HmacSha256).write().map_err(failed)
}

/// Make an identity whose certificate is signed with its own key: for
/// signing where the reader knows the signer and is given the certificate.
pub fn create(new: &NewIdentity, now: i64) -> Res<Opened> {
  let clean = |text: &Option<String>| text.as_deref().map(str::trim).filter(|text| !text.is_empty()).map(str::to_string);
  let name = new.name.trim();
  if name.is_empty() {
    return Err("Type the name for the certificate".into());
  }
  if !(new.years >= 1.0 && new.years <= 30.0) {
    return Err("A certificate can be valid for 1 to 30 years".into());
  }
  let (organization, unit, email, country) = (clean(&new.organization), clean(&new.unit), clean(&new.email), clean(&new.country).map(|c| c.to_uppercase()));
  if country.as_ref().is_some_and(|country| country.len() != 2 || !country.chars().all(|c| c.is_ascii_uppercase())) {
    return Err("Type the country as two letters, for example US".into());
  }
  if email.as_ref().is_some_and(|email| !email.is_ascii() || !email.contains('@')) {
    return Err("A certificate cannot contain that email address".into());
  }
  let mut parts: Vec<(&str, &str)> = Vec::new();
  parts.extend(country.as_deref().map(|country| ("2.5.4.6", country)));
  parts.extend(organization.as_deref().map(|organization| ("2.5.4.10", organization)));
  parts.extend(unit.as_deref().map(|unit| ("2.5.4.11", unit)));
  parts.push(("2.5.4.3", name));
  let key = MemoryKey::generate(new.key)?;
  let spec = CertSpec {
    subject: &certs::name(&parts),
    spki: &key.public_key()?,
    // From a little earlier, for readers whose clocks run behind.
    not_before: now - 300,
    not_after: now + (new.years * 365.25 * 86400.0) as i64,
    authority: false,
    key_usage: certs::DIGITAL_SIGNATURE | certs::NON_REPUDIATION,
    email: email.as_deref(),
    extended_usage: &[],
  };
  let certificate = Cert::parse(&certs::make(&spec, None, &key)?)?;
  Ok(Opened { key, chain: vec![certificate] })
}
