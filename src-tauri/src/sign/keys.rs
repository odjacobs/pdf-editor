//! Keys: digests, private keys held in memory, and checking a signature
//! against a public key as a certificate gives it.

use p256::ecdsa::signature::hazmat::{PrehashSigner, PrehashVerifier};
use rsa::pkcs1::DecodeRsaPublicKey;
use rsa::pkcs8::{DecodePrivateKey, EncodePrivateKey, EncodePublicKey};
use rsa::traits::PublicKeyParts;
use sha1::Sha1;
use sha2::{Digest, Sha256, Sha384, Sha512};
use zeroize::Zeroizing;

use super::ber::{self, Res};
use super::{KeyKind, NewKey, Signer};

pub const RSA: &str = "1.2.840.113549.1.1.1";
pub const RSA_PSS: &str = "1.2.840.113549.1.1.10";
pub const SHA256_WITH_RSA: &str = "1.2.840.113549.1.1.11";
pub const EC_KEY: &str = "1.2.840.10045.2.1";
pub const ECDSA_WITH_SHA256: &str = "1.2.840.10045.4.3.2";
pub const SHA256: &str = "2.16.840.1.101.3.4.2.1";
const P256: &str = "1.2.840.10045.3.1.7";
const P384: &str = "1.3.132.0.34";

#[derive(Clone, Copy, PartialEq, Eq, Hash, Debug)]
pub enum Hash {
  Sha1,
  Sha256,
  Sha384,
  Sha512,
}

impl Hash {
  pub fn from_oid(oid: &str) -> Option<Hash> {
    Some(match oid {
      "1.3.14.3.2.26" => Hash::Sha1,
      SHA256 => Hash::Sha256,
      "2.16.840.1.101.3.4.2.2" => Hash::Sha384,
      "2.16.840.1.101.3.4.2.3" => Hash::Sha512,
      _ => return None,
    })
  }

  pub fn name(self) -> &'static str {
    match self {
      Hash::Sha1 => "SHA-1",
      Hash::Sha256 => "SHA-256",
      Hash::Sha384 => "SHA-384",
      Hash::Sha512 => "SHA-512",
    }
  }

  pub fn hasher(self) -> Hasher {
    match self {
      Hash::Sha1 => Hasher::Sha1(Sha1::new()),
      Hash::Sha256 => Hasher::Sha256(Sha256::new()),
      Hash::Sha384 => Hasher::Sha384(Sha384::new()),
      Hash::Sha512 => Hasher::Sha512(Sha512::new()),
    }
  }

  pub fn digest(self, data: &[u8]) -> Vec<u8> {
    let mut hasher = self.hasher();
    hasher.update(data);
    hasher.finish()
  }
}

/// A digest in the making, fed piece by piece.
pub enum Hasher {
  Sha1(Sha1),
  Sha256(Sha256),
  Sha384(Sha384),
  Sha512(Sha512),
}

impl Hasher {
  pub fn update(&mut self, data: &[u8]) {
    match self {
      Hasher::Sha1(h) => h.update(data),
      Hasher::Sha256(h) => h.update(data),
      Hasher::Sha384(h) => h.update(data),
      Hasher::Sha512(h) => h.update(data),
    }
  }

  pub fn finish(self) -> Vec<u8> {
    match self {
      Hasher::Sha1(h) => h.finalize().to_vec(),
      Hasher::Sha256(h) => h.finalize().to_vec(),
      Hasher::Sha384(h) => h.finalize().to_vec(),
      Hasher::Sha512(h) => h.finalize().to_vec(),
    }
  }
}

pub fn sha256(data: &[u8]) -> [u8; 32] {
  Sha256::digest(data).into()
}

/// Bytes nobody can guess, from the system.
pub fn random(bytes: &mut [u8]) -> Res<()> {
  getrandom::fill(bytes).map_err(|_| "The system gave no random numbers".to_string())
}

// ---- Private keys in memory ---------------------------------------------------

/// A private key read from a file or just made. Both kinds wipe themselves when dropped.
pub enum MemoryKey {
  Rsa(Box<rsa::PrivateKey>),
  P256(p256::ecdsa::SigningKey),
}

impl MemoryKey {
  pub fn generate(kind: NewKey) -> Res<MemoryKey> {
    let bits = match kind {
      NewKey::Rsa2048 => 2048,
      NewKey::Rsa3072 => 3072,
      NewKey::P256 => loop {
        let mut secret = Zeroizing::new([0u8; 32]);
        random(&mut secret[..])?;
        // All but a vanishing few numbers of this size are keys.
        if let Ok(key) = p256::ecdsa::SigningKey::from_slice(&secret[..]) {
          return Ok(MemoryKey::P256(key));
        }
      },
    };
    let key = rsa::PrivateKey::new(&mut getrandom::SysRng, bits).map_err(|e| format!("The program cannot create the key: {e}"))?;
    Ok(MemoryKey::Rsa(Box::new(key)))
  }

  /// From PKCS#8, as a .pfx file holds it.
  pub fn from_pkcs8(der: &[u8]) -> Res<MemoryKey> {
    if let Ok(key) = rsa::PrivateKey::from_pkcs8_der(der) {
      return Ok(MemoryKey::Rsa(Box::new(key)));
    }
    if let Ok(key) = p256::ecdsa::SigningKey::from_pkcs8_der(der) {
      return Ok(MemoryKey::P256(key));
    }
    Err("this version cannot sign with its type of private key (you can use RSA and P-256 keys)".into())
  }

  pub fn to_pkcs8(&self) -> Res<Zeroizing<Vec<u8>>> {
    let document = match self {
      MemoryKey::Rsa(key) => key.to_pkcs8_der(),
      MemoryKey::P256(key) => key.to_pkcs8_der(),
    };
    document.map(|document| Zeroizing::new(document.as_bytes().to_vec())).map_err(|e| format!("The program cannot write the key: {e}"))
  }

  /// The public half, as certificates carry it (SubjectPublicKeyInfo).
  pub fn public_key(&self) -> Res<Vec<u8>> {
    let document = match self {
      MemoryKey::Rsa(key) => key.to_public_key().to_public_key_der(),
      MemoryKey::P256(key) => key.verifying_key().to_public_key_der(),
    };
    document.map(|document| document.as_bytes().to_vec()).map_err(|e| format!("The program cannot write the key: {e}"))
  }
}

impl Signer for MemoryKey {
  fn kind(&self) -> KeyKind {
    match self {
      MemoryKey::Rsa(_) => KeyKind::Rsa,
      MemoryKey::P256(_) => KeyKind::Ecdsa,
    }
  }

  fn sign_sha256(&self, digest: &[u8; 32]) -> Result<Vec<u8>, String> {
    match self {
      MemoryKey::Rsa(key) => key.pkcs1v15_sign_prehash::<Sha256>(digest).map_err(|e| format!("The program cannot sign: {e}")),
      MemoryKey::P256(key) => {
        let signature: p256::ecdsa::Signature = key.sign_prehash(digest).map_err(|e| format!("The program cannot sign: {e}"))?;
        Ok(ecdsa_to_der(&signature.to_bytes()))
      }
    }
  }
}

/// An ECDSA signature as its two numbers side by side, into the DER form signatures carry.
pub fn ecdsa_to_der(pair: &[u8]) -> Vec<u8> {
  let (r, s) = pair.split_at(pair.len() / 2);
  ber::sequence(&[&ber::number(r), &ber::number(s)])
}

/// And back: each number filled out to 'width' bytes.
fn ecdsa_from_der(der: &[u8], width: usize) -> Res<Vec<u8>> {
  let parts = ber::read(der)?.0.inside(ber::SEQUENCE)?;
  let [r, s] = parts.as_slice() else { return Err("it is damaged".into()) };
  let mut pair = vec![0u8; width * 2];
  for (i, part) in [r, s].into_iter().enumerate() {
    let bytes = part.number()?;
    if bytes.len() > width {
      return Err("it is damaged".into());
    }
    pair[(i + 1) * width - bytes.len()..(i + 1) * width].copy_from_slice(bytes);
  }
  Ok(pair)
}

// ---- Checking a signature -----------------------------------------------------

pub enum PublicKey {
  Rsa(rsa::PublicKey),
  P256(p256::ecdsa::VerifyingKey),
  P384(p384::ecdsa::VerifyingKey),
}

impl PublicKey {
  /// From a certificate's SubjectPublicKeyInfo.
  pub fn read(spki: &[u8]) -> Res<PublicKey> {
    let unsupported = |what: &str| format!("it uses a type of key that this version cannot examine ({what})");
    let parts = ber::read(spki)?.0.inside(ber::SEQUENCE)?;
    let [algorithm, key] = parts.as_slice() else { return Err("its key is damaged".into()) };
    let algorithm = algorithm.inside(ber::SEQUENCE)?;
    let id = algorithm.first().ok_or("its key is damaged")?.oid()?;
    let key = key.bits()?;
    match id.as_str() {
      RSA | RSA_PSS => rsa::PublicKey::from_pkcs1_der(key).map(PublicKey::Rsa).map_err(|_| unsupported("an RSA key that is too short, too long or damaged")),
      EC_KEY => {
        let curve = algorithm.get(1).ok_or("its key is damaged")?.oid().map_err(|_| unsupported("an elliptic curve with custom values"))?;
        match curve.as_str() {
          P256 => p256::ecdsa::VerifyingKey::from_sec1_bytes(key).map(PublicKey::P256).map_err(|_| "its key is damaged".to_string()),
          P384 => p384::ecdsa::VerifyingKey::from_sec1_bytes(key).map(PublicKey::P384).map_err(|_| "its key is damaged".to_string()),
          other => Err(unsupported(&format!("elliptic curve {other}"))),
        }
      }
      other => Err(unsupported(other)),
    }
  }

  pub fn kind(&self) -> KeyKind {
    match self {
      PublicKey::Rsa(_) => KeyKind::Rsa,
      _ => KeyKind::Ecdsa,
    }
  }

  /// RSA keys: how many bits long.
  pub fn rsa_bits(&self) -> Option<u32> {
    match self {
      PublicKey::Rsa(key) => Some(key.n().bit_width()),
      _ => None,
    }
  }
}

enum Scheme {
  Pkcs1(Hash),
  Pss(Hash, usize),
  Ecdsa(Hash),
}

/// Which way of signing an algorithm identifier names. 'usual' is the
/// digest to use when the identifier names none (plain "RSA").
fn scheme(oid: &str, parameters: Option<&[u8]>, usual: Option<Hash>) -> Res<Scheme> {
  let unsupported = || format!("this version cannot examine its signature method ({oid})");
  let usual = || usual.ok_or_else(unsupported);
  Ok(match oid {
    RSA => Scheme::Pkcs1(usual()?),
    "1.2.840.113549.1.1.5" | "1.3.14.3.2.29" => Scheme::Pkcs1(Hash::Sha1),
    SHA256_WITH_RSA => Scheme::Pkcs1(Hash::Sha256),
    "1.2.840.113549.1.1.12" => Scheme::Pkcs1(Hash::Sha384),
    "1.2.840.113549.1.1.13" => Scheme::Pkcs1(Hash::Sha512),
    EC_KEY => Scheme::Ecdsa(usual()?),
    "1.2.840.10045.4.1" => Scheme::Ecdsa(Hash::Sha1),
    ECDSA_WITH_SHA256 => Scheme::Ecdsa(Hash::Sha256),
    "1.2.840.10045.4.3.3" => Scheme::Ecdsa(Hash::Sha384),
    "1.2.840.10045.4.3.4" => Scheme::Ecdsa(Hash::Sha512),
    RSA_PSS => {
      // Each part may be left out, and then means SHA-1 and 20 bytes of salt.
      let (mut hash, mut mask, mut salt) = (Hash::Sha1, Hash::Sha1, 20usize);
      let named = |node: &ber::Node| -> Res<Hash> {
        let id = node.inside(ber::SEQUENCE)?.first().ok_or_else(unsupported)?.oid()?;
        Hash::from_oid(&id).ok_or_else(unsupported)
      };
      if let Some(parameters) = parameters {
        for part in ber::read(parameters)?.0.inside(ber::SEQUENCE)? {
          let inner = part.children()?;
          let inner = inner.first().ok_or_else(unsupported)?;
          match part.tag {
            0xa0 => hash = named(inner)?,
            0xa1 => mask = named(inner.inside(ber::SEQUENCE)?.get(1).ok_or_else(unsupported)?)?,
            0xa2 => salt = inner.small()? as usize,
            _ => {}
          }
        }
      }
      if mask != hash || salt > 512 {
        return Err(unsupported());
      }
      Scheme::Pss(hash, salt)
    }
    _ => return Err(unsupported()),
  })
}

/// What a signature was found to be made with.
pub struct Made {
  pub hash: Hash,
  /// Such as "SHA-256 with RSA (2048 bits)".
  pub words: String,
  pub rsa_bits: Option<u32>,
}

/// Check 'signature' against the key in 'spki'. 'digest_of' gives the
/// digest of what was signed, for the digest the signature turns out to
/// use. Ok with false is a signature that does not fit; Err is one that
/// could not be checked at all.
pub fn verify(spki: &[u8], algorithm: &str, parameters: Option<&[u8]>, usual: Option<Hash>, digest_of: &dyn Fn(Hash) -> Res<Vec<u8>>, signature: &[u8]) -> Res<(Made, bool)> {
  let key = PublicKey::read(spki)?;
  let scheme = scheme(algorithm, parameters, usual)?;
  let mismatch = || "its key and its signature method do not agree".to_string();
  let (hash, fits, words) = match (&key, scheme) {
    (PublicKey::Rsa(key), Scheme::Pkcs1(hash)) => {
      let digest = digest_of(hash)?;
      let fits = match hash {
        Hash::Sha1 => key.pkcs1v15_verify_prehash::<Sha1>(&digest, signature),
        Hash::Sha256 => key.pkcs1v15_verify_prehash::<Sha256>(&digest, signature),
        Hash::Sha384 => key.pkcs1v15_verify_prehash::<Sha384>(&digest, signature),
        Hash::Sha512 => key.pkcs1v15_verify_prehash::<Sha512>(&digest, signature),
      };
      (hash, fits.is_ok(), format!("{} with RSA ({} bits)", hash.name(), key.n().bit_width()))
    }
    (PublicKey::Rsa(key), Scheme::Pss(hash, salt)) => {
      let digest = digest_of(hash)?;
      let fits = rsa::pss::Signature::try_from(signature).is_ok_and(|signature| match hash {
        Hash::Sha1 => rsa::pss::VerifyingKey::<Sha1>::new_with_salt_len(key.clone(), salt).verify_prehash(&digest, &signature).is_ok(),
        Hash::Sha256 => rsa::pss::VerifyingKey::<Sha256>::new_with_salt_len(key.clone(), salt).verify_prehash(&digest, &signature).is_ok(),
        Hash::Sha384 => rsa::pss::VerifyingKey::<Sha384>::new_with_salt_len(key.clone(), salt).verify_prehash(&digest, &signature).is_ok(),
        Hash::Sha512 => rsa::pss::VerifyingKey::<Sha512>::new_with_salt_len(key.clone(), salt).verify_prehash(&digest, &signature).is_ok(),
      });
      (hash, fits, format!("{} with RSA-PSS ({} bits)", hash.name(), key.n().bit_width()))
    }
    (PublicKey::P256(key), Scheme::Ecdsa(hash)) => {
      let digest = digest_of(hash)?;
      let fits = ecdsa_from_der(signature, 32).ok().and_then(|pair| p256::ecdsa::Signature::from_slice(&pair).ok()).is_some_and(|signature| key.verify_prehash(&digest, &signature).is_ok());
      (hash, fits, format!("{} with ECDSA (P-256)", hash.name()))
    }
    (PublicKey::P384(key), Scheme::Ecdsa(hash)) => {
      let digest = digest_of(hash)?;
      let fits = ecdsa_from_der(signature, 48).ok().and_then(|pair| p384::ecdsa::Signature::from_slice(&pair).ok()).is_some_and(|signature| key.verify_prehash(&digest, &signature).is_ok());
      (hash, fits, format!("{} with ECDSA (P-384)", hash.name()))
    }
    _ => return Err(mismatch()),
  };
  Ok((Made { hash, words, rsa_bits: key.rsa_bits() }, fits))
}
