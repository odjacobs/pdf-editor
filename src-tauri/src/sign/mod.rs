//! Certificate signatures: making the signature that goes into a document
//! prepared for signing, checking the signatures a document already has,
//! and the certificates to sign with.
//!
//! Everything in this folder but 'commands' is plain Rust that asks nothing
//! of the operating system or of Tauri, so it is tested by itself. What does
//! need the system (certificates the system keeps, keys that never leave
//! it, and its list of trusted authorities) comes in through the 'Signer'
//! and 'TrustStore' traits, which the platform layer implements.
//!
//! The ASN.1 is read and written here by hand ('ber'): signatures in real
//! documents are often not strict DER, and what was signed is the bytes as
//! they stand. The cryptography is all from the RustCrypto crates.

pub mod ber;
pub mod certs;
pub mod cms;
pub mod commands;
pub mod file;
pub mod keys;
pub mod pfx;
pub mod time;
pub mod tsp;
pub mod verify;

#[cfg(test)]
mod tests;

use serde::{Deserialize, Serialize};

/// The two kinds of key signatures are made with here.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum KeyKind {
  Rsa,
  Ecdsa,
}

/// Something that can sign with a private key, wherever the key is kept.
pub trait Signer {
  fn kind(&self) -> KeyKind;

  /// Sign a SHA-256 digest. An RSA key answers with a PKCS#1 v1.5
  /// signature; an elliptic-curve key with an ECDSA signature in DER.
  fn sign_sha256(&self, digest: &[u8; 32]) -> Result<Vec<u8>, String>;
}

// Where the system has no list of trusted authorities to ask, nothing answers with some of these.
#[allow(dead_code)]
#[derive(Clone, Copy, PartialEq, Eq, Debug, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Trust {
  Trusted,
  Untrusted,
  Expired,
  Revoked,
  Unknown,
}

pub struct TrustAnswer {
  pub trust: Trust,
  /// In words, what was found and how it was looked for.
  pub detail: String,
}

/// Who says whether a certificate leads to a trusted authority.
pub trait TrustStore {
  /// 'chain' is the certificate in question first, then those above it as
  /// far as the signature carries them, each in DER; 'at' is the time the
  /// question is asked for, in seconds since 1970.
  fn check(&self, chain: &[Vec<u8>], at: i64) -> TrustAnswer;
}

// ---- What the page is told, as in src/engine/protect-types.ts -----------------

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Identity {
  pub id: String,
  pub name: String,
  pub subject: String,
  pub issuer: String,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub email: Option<String>,
  pub serial: String,
  pub valid_from: String,
  pub valid_to: String,
  pub source: &'static str,
  pub self_signed: bool,
  pub warnings: Vec<String>,
}

#[derive(Deserialize, Clone, Copy, PartialEq, Eq, Debug)]
pub enum NewKey {
  #[serde(rename = "rsa-2048")]
  Rsa2048,
  #[serde(rename = "rsa-3072")]
  Rsa3072,
  #[serde(rename = "p-256")]
  P256,
}

#[derive(Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct NewIdentity {
  pub name: String,
  pub organization: Option<String>,
  pub unit: Option<String>,
  pub email: Option<String>,
  pub country: Option<String>,
  pub years: f64,
  pub key: NewKey,
}

#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CertificateInfo {
  pub subject: String,
  pub issuer: String,
  pub serial: String,
  pub valid_from: String,
  pub valid_to: String,
  pub fingerprint: String,
}

#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct TimestampInfo {
  pub time: String,
  pub authority: String,
  pub intact: bool,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct SignatureCheck {
  pub intact: bool,
  pub trust: Trust,
  pub trust_detail: String,
  pub chain: Vec<CertificateInfo>,
  pub algorithm: String,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub claimed_time: Option<String>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub timestamp: Option<TimestampInfo>,
  pub notes: Vec<String>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub error: Option<String>,
}

impl SignatureCheck {
  /// For a signature that could not be read at all.
  pub fn unreadable(error: String) -> Self {
    SignatureCheck {
      intact: false,
      trust: Trust::Unknown,
      trust_detail: String::new(),
      chain: Vec::new(),
      algorithm: String::new(),
      claimed_time: None,
      timestamp: None,
      notes: Vec::new(),
      error: Some(error),
    }
  }
}

pub fn hex(bytes: &[u8]) -> String {
  bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}
