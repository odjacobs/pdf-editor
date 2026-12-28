//! Making a signature: a CMS SignedData that stands apart from what it
//! signs, in the form PDF readers take for /SubFilter ETSI.CAdES.detached.

use std::io::Read;

use super::ber::{self, Res};
use super::certs::Cert;
use super::keys::{self, Hash};
use super::{KeyKind, Signer};

pub const DATA: &str = "1.2.840.113549.1.7.1";
pub const SIGNED_DATA: &str = "1.2.840.113549.1.7.2";
pub const CONTENT_TYPE: &str = "1.2.840.113549.1.9.3";
pub const MESSAGE_DIGEST: &str = "1.2.840.113549.1.9.4";
pub const SIGNING_TIME: &str = "1.2.840.113549.1.9.5";
pub const SIGNING_CERTIFICATE: &str = "1.2.840.113549.1.9.16.2.12";
pub const SIGNING_CERTIFICATE_V2: &str = "1.2.840.113549.1.9.16.2.47";
pub const TIMESTAMP_TOKEN: &str = "1.2.840.113549.1.9.16.2.14";

fn attribute(kind: &str, value: &[u8]) -> Vec<u8> {
  ber::sequence(&[&ber::oid(kind), &ber::tlv(ber::SET, value)])
}

/// A signature that has been made and can still be given a timestamp.
pub struct Signature {
  content_type: String,
  content: Option<Vec<u8>>,
  certificates: Vec<Vec<u8>>,
  /// The signer's part up to and including the signature itself.
  signer: Vec<u8>,
  value: Vec<u8>,
  digest: [u8; 32],
  timestamp: Option<Vec<u8>>,
}

impl Signature {
  /// The signature value: what a time authority is asked to stamp.
  pub fn value(&self) -> &[u8] {
    &self.value
  }

  /// The SHA-256 digest of what was signed.
  pub fn digest(&self) -> &[u8; 32] {
    &self.digest
  }

  /// Add a time authority's token, outside what the signer signed.
  pub fn add_timestamp(&mut self, token: &[u8]) {
    self.timestamp = Some(token.to_vec());
  }

  pub fn to_der(&self) -> Vec<u8> {
    let unsigned = self.timestamp.as_ref().map(|token| ber::tagged(1, &attribute(TIMESTAMP_TOKEN, token))).unwrap_or_default();
    let signer = ber::tlv(ber::SEQUENCE, &[self.signer.as_slice(), &unsigned].concat());
    let content = self.content.as_ref().map(|content| ber::tagged(0, &ber::octets(content))).unwrap_or_default();
    let signed_data = ber::sequence(&[
      // Version 1, or 3 when what is signed is not plain data.
      &ber::small(if self.content_type == DATA { 1 } else { 3 }),
      &ber::tlv(ber::SET, &ber::algorithm(keys::SHA256, true)),
      &ber::sequence(&[&ber::oid(&self.content_type), &content]),
      &ber::set_of(0xa0, self.certificates.clone()),
      &ber::tlv(ber::SET, &signer),
    ]);
    ber::sequence(&[&ber::oid(SIGNED_DATA), &ber::tagged(0, &signed_data)])
  }
}

/// Sign the SHA-256 'digest' of a document's covered bytes. 'chain' is the
/// signer's certificate first, then those above it; all go into the
/// signature. There is no signing-time attribute: CAdES in PDF forbids it
/// (the time is the document's /M, and the timestamp's when there is one).
pub fn sign(digest: &[u8; 32], signer: &dyn Signer, chain: &[Cert]) -> Res<Signature> {
  build(DATA, None, digest, signer, chain)
}

/// Sign what 'covered' yields, read piece by piece.
pub fn sign_reader(mut covered: impl Read, signer: &dyn Signer, chain: &[Cert]) -> Res<Signature> {
  let mut hasher = Hash::Sha256.hasher();
  let mut buffer = vec![0u8; 1 << 20];
  loop {
    match covered.read(&mut buffer) {
      Ok(0) => break,
      Ok(count) => hasher.update(&buffer[..count]),
      Err(e) if e.kind() == std::io::ErrorKind::Interrupted => {}
      Err(e) => return Err(format!("The program cannot read the document: {e}")),
    }
  }
  let digest: [u8; 32] = hasher.finish().try_into().map_err(|_| "The digest is not correct".to_string())?;
  sign(&digest, signer, chain)
}

/// The general form: 'content', when given, travels inside the signature
/// (as a time authority's token carries what it states).
pub fn build(content_type: &str, content: Option<&[u8]>, digest: &[u8; 32], signer: &dyn Signer, chain: &[Cert]) -> Res<Signature> {
  let certificate = chain.first().ok_or("There is no certificate to sign with")?;
  if certificate.key_kind() != Some(signer.kind()) {
    return Err("The certificate and the key do not agree".into());
  }
  // The signer's certificate by its SHA-256 digest, so that no other can be put in its place (ESS signing-certificate-v2).
  let named = ber::sequence(&[&ber::sequence(&[&ber::sequence(&[&ber::octets(&keys::sha256(&certificate.der))])])]);
  let attributes = ber::set_of(
    ber::SET,
    vec![attribute(CONTENT_TYPE, &ber::oid(content_type)), attribute(MESSAGE_DIGEST, &ber::octets(digest)), attribute(SIGNING_CERTIFICATE_V2, &named)],
  );
  // What is signed is the attributes as a set; inside the signer's part the same bytes carry tag [0].
  let value = signer.sign_sha256(&keys::sha256(&attributes))?;
  let mut tagged = attributes;
  tagged[0] = 0xa0;
  let algorithm = match signer.kind() {
    // Plain "RSA" is what the widest range of readers take.
    KeyKind::Rsa => ber::algorithm(keys::RSA, true),
    KeyKind::Ecdsa => ber::algorithm(keys::ECDSA_WITH_SHA256, false),
  };
  let signer = [
    ber::small(1),
    ber::sequence(&[&certificate.issuer, &certificate.serial_der]),
    ber::algorithm(keys::SHA256, true),
    tagged,
    algorithm,
    ber::octets(&value),
  ]
  .concat();
  Ok(Signature { content_type: content_type.to_string(), content: content.map(<[u8]>::to_vec), certificates: chain.iter().map(|cert| cert.der.clone()).collect(), signer, value, digest: *digest, timestamp: None })
}
