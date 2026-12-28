//! Tests of the pure signing code. Every certificate and key is made here;
//! nothing touches the system's certificate store, and the only network
//! exchange is with a time authority that the test itself runs on 127.0.0.1.

mod commands;
mod openssl;
pub mod timestamp;

use std::fs;
use std::path::{Path, PathBuf};
use std::time::Instant;

use super::certs::{self, Cert, CertSpec};
use super::keys::{self, Hash, MemoryKey};
use super::{NewIdentity, NewKey, SignatureCheck, Signer, Trust, TrustAnswer, TrustStore, ber, cms, file, pfx, time, verify};

const DAY: i64 = 86400;

/// A certificate and its key.
pub struct Made {
  pub key: MemoryKey,
  pub cert: Cert,
}

/// Make a certificate for 'key', signed by 'issuer' or by itself.
pub fn certify(name: &str, key: MemoryKey, issuer: Option<&Made>, authority: bool, from: i64, to: i64, extended_usage: &[&str]) -> Made {
  let spec = CertSpec {
    subject: &certs::name(&[("2.5.4.6", "GB"), ("2.5.4.10", "Test Works"), ("2.5.4.3", name)]),
    spki: &key.public_key().unwrap(),
    not_before: from,
    not_after: to,
    authority,
    key_usage: if authority { certs::CERT_SIGN | certs::CRL_SIGN } else { certs::DIGITAL_SIGNATURE | certs::NON_REPUDIATION },
    email: None,
    extended_usage,
  };
  let der = certs::make(&spec, issuer.map(|issuer| &issuer.cert), issuer.map_or(&key as &dyn Signer, |issuer| &issuer.key)).unwrap();
  Made { cert: Cert::parse(&der).unwrap(), key }
}

pub fn authority(name: &str, issuer: Option<&Made>) -> Made {
  let now = time::now();
  certify(name, MemoryKey::generate(NewKey::P256).unwrap(), issuer, true, now - 3650 * DAY, now + 3650 * DAY, &[])
}

pub fn person(name: &str, kind: NewKey, issuer: Option<&Made>) -> Made {
  let now = time::now();
  certify(name, MemoryKey::generate(kind).unwrap(), issuer, false, now - DAY, now + 365 * DAY, &[])
}

/// A trust store for tests: trusted is a chain that ends in one of these certificates.
pub struct Roots(pub Vec<Vec<u8>>);

impl TrustStore for Roots {
  fn check(&self, chain: &[Vec<u8>], _at: i64) -> TrustAnswer {
    if chain.last().is_some_and(|top| self.0.contains(top)) {
      TrustAnswer { trust: Trust::Trusted, detail: "The certificate leads to an authority the test trusts.".into() }
    } else {
      TrustAnswer { trust: Trust::Untrusted, detail: "The certificate leads to no authority the test trusts.".into() }
    }
  }
}

/// Bytes shaped like a document prepared for signing: a signature dictionary with room for the signature.
pub struct Prepared {
  pub bytes: Vec<u8>,
  pub byte_range: [u64; 4],
  /// Where the hexadecimal digits go, and how many.
  pub offset: u64,
  pub length: u64,
}

pub fn prepared(room: usize) -> Prepared {
  let head = b"%PDF-1.7\n1 0 obj\n<< /Type /Sig /Filter /Adobe.PPKLite /SubFilter /ETSI.CAdES.detached /M (D:20260101120000Z) /Contents <";
  let tail = b"> >>\nendobj\nxref\n0 1\ntrailer\n<< /Size 2 >>\n%%EOF\n";
  let bytes = [&head[..], &vec![b'0'; room * 2], &tail[..]].concat();
  let (offset, length) = (head.len() as u64, room as u64 * 2);
  Prepared { byte_range: [0, offset - 1, offset + length + 1, bytes.len() as u64 - (offset + length + 1)], bytes, offset, length }
}

pub struct Document {
  _folder: tempfile::TempDir,
  pub path: PathBuf,
  pub prepared: Prepared,
}

impl Document {
  pub fn new(room: usize) -> Document {
    let folder = tempfile::tempdir().unwrap();
    let path = folder.path().join("document.pdf");
    let prepared = prepared(room);
    fs::write(&path, &prepared.bytes).unwrap();
    Document { _folder: folder, path, prepared }
  }

  pub fn ranges(&self) -> [(u64, u64); 2] {
    file::ranges(self.prepared.byte_range, fs::metadata(&self.path).unwrap().len()).unwrap()
  }

  /// Sign in place, as the sign_file command does.
  pub fn sign(&self, signer: &dyn Signer, chain: &[Cert]) -> cms::Signature {
    let signature = cms::sign_reader(file::Covered::open(&self.path, &self.ranges()).unwrap(), signer, chain).unwrap();
    self.write(&signature.to_der());
    signature
  }

  pub fn write(&self, signature: &[u8]) {
    file::write_signature(&self.path, self.prepared.offset, self.prepared.length, signature).unwrap();
  }

  /// The signature as it is in the file, padding and all.
  pub fn contents(&self) -> Vec<u8> {
    let bytes = fs::read(&self.path).unwrap();
    let digits = &bytes[self.prepared.offset as usize..(self.prepared.offset + self.prepared.length) as usize];
    digits.chunks(2).map(|pair| u8::from_str_radix(std::str::from_utf8(pair).unwrap(), 16).unwrap()).collect()
  }

  pub fn check(&self, contents: &[u8], sub_filter: &str, stated: Option<i64>, store: &dyn TrustStore) -> SignatureCheck {
    check_file(&self.path, &self.ranges(), contents, sub_filter, stated, store)
  }

  /// Change one byte of what the signature covers.
  pub fn flip(&self, at: usize) {
    let mut bytes = fs::read(&self.path).unwrap();
    bytes[at] ^= 0x01;
    fs::write(&self.path, bytes).unwrap();
  }
}

pub fn check_file(path: &Path, ranges: &[(u64, u64)], contents: &[u8], sub_filter: &str, stated: Option<i64>, store: &dyn TrustStore) -> SignatureCheck {
  verify::verify(&|hash: Hash| file::digest(path, ranges, hash).map_err(|e| e.to_string()), contents, sub_filter, stated, store, time::now())
}

/// The DER of a signature without the zeros a document pads it with.
pub fn trimmed(contents: &[u8]) -> Vec<u8> {
  ber::read(contents).unwrap().0.raw.to_vec()
}

const CADES: &str = "ETSI.CAdES.detached";

fn round_trip(kind: NewKey, words: &str) {
  let signer = person("Ada Lovelace", kind, None);
  let document = Document::new(8192);
  document.sign(&signer.key, std::slice::from_ref(&signer.cert));
  let contents = document.contents();
  let nobody = Roots(Vec::new());

  let check = document.check(&contents, CADES, None, &nobody);
  assert_eq!(check.error, None);
  assert!(check.intact);
  assert_eq!(check.algorithm, words);
  assert_eq!(check.trust, Trust::Untrusted);
  assert!(check.trust_detail.contains("did not examine revocation"), "{}", check.trust_detail);
  assert!(check.trust_detail.contains("today, because the signature gives no time"), "{}", check.trust_detail);
  assert_eq!(check.chain.len(), 1);
  assert_eq!(check.chain[0].subject, "CN=Ada Lovelace, O=Test Works, C=GB");
  assert_eq!(check.chain[0].fingerprint, super::hex(&keys::sha256(&signer.cert.der)));
  assert_eq!(check.claimed_time, None);
  assert_eq!(check.timestamp, None);
  assert!(check.notes.is_empty(), "{:?}", check.notes);
  // The same without the padding, and for the older name of this kind of signature.
  assert!(document.check(&trimmed(&contents), "adbe.pkcs7.detached", None, &nobody).intact);
  // Trusted when the store knows the certificate.
  let knows = Roots(vec![signer.cert.der.clone()]);
  let check = document.check(&contents, CADES, None, &knows);
  assert_eq!((check.intact, check.trust), (true, Trust::Trusted));
  assert!(check.trust_detail.contains("did not examine revocation"));

  // The signature itself changed: one byte of the signature value, which is the last thing in it.
  let mut spoiled = trimmed(&contents);
  let last = spoiled.len() - 1;
  spoiled[last] ^= 0x01;
  let check = document.check(&spoiled, CADES, None, &nobody);
  assert!(!check.intact);
  assert_eq!(check.error, None);
  assert!(check.notes[0].contains("does not agree with the signer's certificate"), "{:?}", check.notes);
  // Cut short: unreadable, and said so.
  let check = document.check(&contents[..trimmed(&contents).len() / 2], CADES, None, &nobody);
  assert!(!check.intact);
  assert!(check.error.as_deref().is_some_and(|error| error.starts_with("The program cannot read the signature")), "{:?}", check.error);
  assert!(document.check(&[], CADES, None, &nobody).error.is_some());

  // One covered byte changed, before the signature and after it.
  for at in [10, document.prepared.bytes.len() - 3] {
    document.flip(at);
    let check = document.check(&contents, CADES, None, &knows);
    assert!(!check.intact, "a change at byte {at} went unnoticed");
    assert_eq!(check.error, None);
    assert!(check.notes[0].contains("changed after the signature"), "{:?}", check.notes);
    document.flip(at);
  }
  assert!(document.check(&contents, CADES, None, &knows).intact);
}

#[test]
fn rsa_signs_and_verifies() {
  round_trip(NewKey::Rsa2048, "SHA-256 with RSA (2048 bits)");
}

#[test]
fn p256_signs_and_verifies() {
  round_trip(NewKey::P256, "SHA-256 with ECDSA (P-256)");
}

/// The signature has the form readers expect of ETSI.CAdES.detached.
#[test]
fn the_signature_is_cades_shaped() {
  let root = authority("Test Root", None);
  let signer = person("Ada Lovelace", NewKey::Rsa2048, Some(&root));
  let signature = cms::sign(&keys::sha256(b"document"), &signer.key, &[signer.cert.clone(), root.cert.clone()]).unwrap().to_der();
  let outer = ber::read(&signature).unwrap().0.inside(ber::SEQUENCE).unwrap();
  assert_eq!(outer[0].oid().unwrap(), cms::SIGNED_DATA);
  let fields = outer[1].children().unwrap()[0].inside(ber::SEQUENCE).unwrap();
  assert_eq!(fields[0].small().unwrap(), 1);
  // Detached: the content's kind and no content.
  let content = fields[2].inside(ber::SEQUENCE).unwrap();
  assert_eq!((content.len(), content[0].oid().unwrap().as_str()), (1, cms::DATA));
  // Both certificates travel with it.
  assert_eq!(fields[3].tag, 0xa0);
  assert_eq!(fields[3].children().unwrap().len(), 2);
  let signer_info = fields[4].inside(ber::SET).unwrap()[0].inside(ber::SEQUENCE).unwrap();
  assert_eq!(signer_info.len(), 6, "no unsigned attributes without a timestamp");
  let mut kinds: Vec<String> = signer_info[3].children().unwrap().iter().map(|attribute| attribute.children().unwrap()[0].oid().unwrap()).collect();
  kinds.sort();
  // Content type, message digest, signing certificate (v2) and nothing else: no signing time.
  assert_eq!(kinds, [cms::SIGNING_CERTIFICATE_V2, cms::CONTENT_TYPE, cms::MESSAGE_DIGEST]);
  assert_eq!(signer_info[2].inside(ber::SEQUENCE).unwrap()[0].oid().unwrap(), keys::SHA256);
  assert_eq!(signer_info[4].inside(ber::SEQUENCE).unwrap()[0].oid().unwrap(), keys::RSA);
  // Strict DER all through: reading it and writing it out again changes nothing.
  assert_eq!(ber::read(&signature).unwrap().0.to_der(), signature);
}

#[test]
fn a_chain_is_followed_to_its_root() {
  let root = authority("Test Root", None);
  let between = authority("Test Issuing Authority", Some(&root));
  let signer = person("Ada Lovelace", NewKey::P256, Some(&between));
  let document = Document::new(8192);
  // Given out of order, as signatures sometimes carry them.
  document.sign(&signer.key, &[signer.cert.clone(), root.cert.clone(), between.cert.clone()]);
  let contents = document.contents();

  let check = document.check(&contents, CADES, None, &Roots(vec![root.cert.der.clone()]));
  assert_eq!((check.intact, check.trust), (true, Trust::Trusted), "{}", check.trust_detail);
  let subjects: Vec<&str> = check.chain.iter().map(|cert| cert.subject.as_str()).collect();
  assert_eq!(subjects, ["CN=Ada Lovelace, O=Test Works, C=GB", "CN=Test Issuing Authority, O=Test Works, C=GB", "CN=Test Root, O=Test Works, C=GB"]);
  assert_eq!(check.chain[0].issuer, check.chain[1].subject);
  assert!(check.notes.is_empty(), "{:?}", check.notes);

  // A store that does not know the root: whole, but not trusted.
  let other = authority("Another Root", None);
  let check = document.check(&contents, CADES, None, &Roots(vec![other.cert.der.clone()]));
  assert_eq!((check.intact, check.trust, check.chain.len()), (true, Trust::Untrusted, 3));

  // An issuer of the right name but the wrong key is not taken for a link.
  let impostor = authority("Test Issuing Authority", None);
  let document = Document::new(8192);
  document.sign(&signer.key, &[signer.cert.clone(), impostor.cert.clone()]);
  let check = document.check(&document.contents(), CADES, None, &Roots(vec![impostor.cert.der.clone()]));
  assert_eq!((check.intact, check.trust, check.chain.len()), (true, Trust::Untrusted, 1));
  assert!(check.notes.iter().any(|note| note.contains("did not sign")), "{:?}", check.notes);

  // A certificate that is nobody's authority cannot be a link, even when its key did sign the next one.
  let now = time::now();
  let forged = certify("Mallory", MemoryKey::generate(NewKey::P256).unwrap(), Some(&signer), false, now - DAY, now + DAY, &[]);
  assert_eq!(forged.cert.signed_by(&signer.cert), Some(true));
  let document = Document::new(8192);
  document.sign(&forged.key, &[forged.cert.clone(), signer.cert.clone(), between.cert.clone(), root.cert.clone()]);
  let check = document.check(&document.contents(), CADES, None, &Roots(vec![root.cert.der.clone()]));
  assert_eq!((check.intact, check.trust, check.chain.len()), (true, Trust::Untrusted, 1));
  assert!(check.notes.iter().any(|note| note.contains("cannot issue certificates")), "{:?}", check.notes);

  // A link signed in a way that cannot be checked here is followed, and said to be unchecked: the trust
  // store has the last word. (The certificate's signature algorithm is renamed to one that does not exist.)
  let renamed = |der: &[u8]| {
    let mut der = der.to_vec();
    let id = ber::oid(keys::ECDSA_WITH_SHA256);
    let places: Vec<usize> = (0..der.len() - id.len()).filter(|at| der[*at..*at + id.len()] == id[..]).collect();
    assert_eq!(places.len(), 2);
    places.iter().for_each(|at| der[at + id.len() - 1] = 0x7f);
    Cert::parse(&der).unwrap()
  };
  let odd = renamed(&signer.cert.der);
  assert_eq!(odd.signed_by(&between.cert), None);
  let document = Document::new(8192);
  document.sign(&signer.key, &[odd.clone(), between.cert.clone(), root.cert.clone()]);
  let check = document.check(&document.contents(), CADES, None, &Roots(vec![root.cert.der.clone()]));
  assert_eq!((check.intact, check.trust, check.chain.len()), (true, Trust::Trusted, 3));
  assert!(check.notes.iter().any(|note| note.contains("did not examine the link")), "{:?}", check.notes);
}

#[test]
fn an_expired_certificate_is_reported() {
  let now = time::now();
  let root = authority("Test Root", None);
  let key = MemoryKey::generate(NewKey::P256).unwrap();
  let signer = certify("Ada Lovelace", key, Some(&root), false, now - 730 * DAY, now - 365 * DAY, &[]);
  let document = Document::new(8192);
  document.sign(&signer.key, &[signer.cert.clone(), root.cert.clone()]);
  let contents = document.contents();
  let store = Roots(vec![root.cert.der.clone()]);

  let check = document.check(&contents, CADES, None, &store);
  assert_eq!((check.intact, check.trust), (true, Trust::Expired));
  assert!(check.trust_detail.contains("Ada Lovelace's certificate was not valid on"), "{}", check.trust_detail);
  assert!(check.trust_detail.contains("did not examine revocation"));
  // With the document's own time for the signature (not proven) inside the certificate's life, it is judged as of then.
  let check = document.check(&contents, CADES, Some(now - 500 * DAY), &store);
  assert_eq!((check.intact, check.trust), (true, Trust::Trusted));
  assert!(check.trust_detail.contains("which is not proven"), "{}", check.trust_detail);
  // And one that is not valid yet.
  let key = MemoryKey::generate(NewKey::P256).unwrap();
  let early = certify("Grace Hopper", key, Some(&root), false, now + DAY, now + 30 * DAY, &[]);
  let document = Document::new(8192);
  document.sign(&early.key, &[early.cert.clone(), root.cert.clone()]);
  assert_eq!(document.check(&document.contents(), CADES, None, &store).trust, Trust::Expired);
  assert!(early.cert.warnings(now)[0].contains("not valid until"));
  assert!(signer.cert.warnings(now)[0].contains("expired on"));
}

#[test]
fn older_kinds_of_signature() {
  let signer = person("Ada Lovelace", NewKey::Rsa2048, None);
  let chain = std::slice::from_ref(&signer.cert);
  let document = Document::new(8192);
  let nobody = Roots(Vec::new());
  // adbe.pkcs7.sha1: the signature carries the SHA-1 digest of the document and signs that.
  let digest = file::digest(&document.path, &document.ranges(), Hash::Sha1).unwrap();
  let signature = cms::build(cms::DATA, Some(&digest), &keys::sha256(&digest), &signer.key, chain).unwrap().to_der();
  document.write(&signature);
  let check = document.check(&document.contents(), "adbe.pkcs7.sha1", None, &nobody);
  assert_eq!((check.intact, &check.error), (true, &None));
  assert!(check.notes.iter().any(|note| note.contains("SHA-1")), "{:?}", check.notes);
  document.flip(4);
  assert!(!document.check(&document.contents(), "adbe.pkcs7.sha1", None, &nobody).intact);
  document.flip(4);
  // Such a signature is not one that signs the document's bytes directly.
  assert!(document.check(&document.contents(), CADES, None, &nobody).error.is_some());
  // Kinds that are not checked say so.
  for kind in ["adbe.x509.rsa_sha1", "Something.Else"] {
    let check = document.check(&document.contents(), kind, None, &nobody);
    assert!(check.error.as_deref().is_some_and(|error| error.contains(kind) && error.contains("does not examine")), "{:?}", check.error);
  }
}

/// Signatures in real documents are not always strict DER: lengths left open, sets out of order.
#[test]
fn a_signature_with_open_lengths_is_read() {
  let signer = person("Ada Lovelace", NewKey::P256, None);
  let document = Document::new(8192);
  document.sign(&signer.key, std::slice::from_ref(&signer.cert));
  let strict = trimmed(&document.contents());
  let outer = ber::read(&strict).unwrap().0.inside(ber::SEQUENCE).unwrap();
  let signed_data = outer[1].children().unwrap()[0];
  // The three outer layers with their lengths left open, each closed by two zero bytes.
  let open = [&[0x30, 0x80][..], outer[0].raw, &[0xa0, 0x80, 0x30, 0x80], signed_data.body, &[0, 0, 0, 0, 0, 0]].concat();
  assert_ne!(open, strict);
  let check = document.check(&open, CADES, None, &Roots(Vec::new()));
  assert_eq!((check.intact, &check.error), (true, &None));
  document.flip(3);
  assert!(!document.check(&open, CADES, None, &Roots(Vec::new())).intact);
}

/// Whatever is done to a signature, checking it ends in an answer.
#[test]
fn damaged_signatures_never_panic() {
  for kind in [NewKey::P256, NewKey::Rsa2048] {
    let root = authority("Test Root", None);
    let signer = person("Ada Lovelace", kind, Some(&root));
    let document = Document::new(8192);
    document.sign(&signer.key, &[signer.cert.clone(), root.cert.clone()]);
    let good = trimmed(&document.contents());
    let store = Roots(vec![root.cert.der.clone()]);
    let digest = file::digest(&document.path, &document.ranges(), Hash::Sha256).unwrap();
    let check = |contents: &[u8]| verify::verify(&|hash: Hash| if hash == Hash::Sha256 { Ok(digest.clone()) } else { Ok(hash.digest(b"")) }, contents, CADES, None, &store, time::now());
    assert!(check(&good).intact);

    // Cut short at every length: never intact, always an error.
    for length in 0..good.len() {
      let result = check(&good[..length]);
      assert!(!result.intact && result.error.is_some(), "cut to {length} bytes of {}", good.len());
    }
    // Every byte changed in turn, two ways. A change to a part that says nothing (version numbers, the list
    // of digests used, an empty parameter) may pass; none may pass to the certificates, to who the signer
    // is, to what was signed, or to the signature.
    let fields = ber::read(&good).unwrap().0.children().unwrap()[1].children().unwrap()[0].children().unwrap();
    let signer_info = fields[4].children().unwrap()[0].children().unwrap();
    let place = |node: &ber::Node| {
      let start = node.raw.as_ptr() as usize - good.as_ptr() as usize;
      start..start + node.raw.len()
    };
    let guarded = [place(&fields[2]), place(&fields[3]), place(&signer_info[1]), place(&signer_info[3]), place(&signer_info[5])];
    let mut unnoticed = 0;
    for at in 0..good.len() {
      for mask in [0x01u8, 0x80] {
        let mut changed = good.clone();
        changed[at] ^= mask;
        let result = check(&changed);
        if result.intact && result.trust == Trust::Trusted && result.error.is_none() {
          unnoticed += 1;
          assert!(!guarded.iter().any(|part| part.contains(&at)), "a change to byte {at} (mask {mask:#x}) went unnoticed: part {:?} of {guarded:?}, bytes {:02x?}", guarded.iter().position(|part| part.contains(&at)), &good[at.saturating_sub(12)..(at + 6).min(good.len())]);
        }
      }
    }
    println!("{kind:?}: {unnoticed} of {} one-bit changes, all to parts that say nothing, left the signature whole and trusted", good.len() * 2);
    assert!(unnoticed * 20 < good.len() * 2, "too many changes went unnoticed: {unnoticed}");
  }
  let nobody = Roots(Vec::new());
  let check = |contents: &[u8]| verify::verify(&|hash: Hash| Ok(hash.digest(b"")), contents, CADES, None, &nobody, 0);
  // Noise, from a fixed seed.
  let mut seed = 0x2545f4914f6cdd1du64;
  let mut next = || {
    seed ^= seed << 13;
    seed ^= seed >> 7;
    seed ^= seed << 17;
    seed
  };
  for round in 0..2000 {
    let mut noise: Vec<u8> = (0..next() % 300).map(|_| next() as u8).collect();
    // Half of them start like a signature.
    if round % 2 == 0 && noise.len() > 4 {
      noise[..2].copy_from_slice(&[0x30, 0x82]);
    }
    assert!(check(&noise).error.is_some());
  }
  // Things nested without end, lengths that run past the end, and lengths that are enormous.
  assert!(check(&[0x30, 0x80].repeat(100_000)).error.is_some());
  assert!(check(&[0x30, 0x84, 0xff, 0xff, 0xff, 0xff, 0x06, 0x01]).error.is_some());
  assert!(check(&[0x30, 0x88, 1, 2, 3, 4, 5, 6, 7, 8]).error.is_some());
  assert!(check(&[0x24, 0x80].repeat(100_000)).error.is_some());
  // Other kinds of signature take the same care.
  for kind in ["adbe.pkcs7.sha1", "ETSI.RFC3161"] {
    assert!(verify::verify(&|hash: Hash| Ok(hash.digest(b"")), &[0x30, 0x80].repeat(1000), kind, None, &nobody, 0).error.is_some());
  }
}

#[test]
fn the_place_for_the_signature_is_checked() {
  let signer = person("Ada Lovelace", NewKey::P256, None);
  // Too little room: nothing is written, and the error says how much is needed and how much there is.
  let document = Document::new(100);
  let signature = cms::sign_reader(file::Covered::open(&document.path, &document.ranges()).unwrap(), &signer.key, std::slice::from_ref(&signer.cert)).unwrap().to_der();
  let error = file::write_signature(&document.path, document.prepared.offset, document.prepared.length, &signature).unwrap_err().words(|e| e.to_string());
  assert_eq!(error, format!("The signature must have {} bytes, but the document has space for 100. Sign again with more space for the signature.", signature.len()));
  assert_eq!(fs::read(&document.path).unwrap(), document.prepared.bytes);
  // A place that is not where it was said to be, or not empty.
  let spoiled = |error: file::Failure| error.words(|e| e.to_string()).contains("is not empty or is not at the given position");
  let document = Document::new(4096);
  assert!(spoiled(file::write_signature(&document.path, document.prepared.offset + 1, document.prepared.length, &signature).unwrap_err()));
  assert!(spoiled(file::write_signature(&document.path, document.prepared.offset, document.prepared.length - 2, &signature).unwrap_err()));
  assert!(spoiled(file::write_signature(&document.path, document.prepared.offset, 1 << 20, &signature).unwrap_err()));
  assert_eq!(fs::read(&document.path).unwrap(), document.prepared.bytes);
  // Once signed, it cannot be signed over.
  document.write(&signature);
  assert!(spoiled(file::write_signature(&document.path, document.prepared.offset, document.prepared.length, &signature).unwrap_err()));
  // Only the digits changed, and the rest of the room is still zeros.
  let after = fs::read(&document.path).unwrap();
  let (start, end) = (document.prepared.offset as usize, (document.prepared.offset + document.prepared.length) as usize);
  assert_eq!((&after[..start], &after[end..]), (&document.prepared.bytes[..start], &document.prepared.bytes[end..]));
  assert!(after[start + signature.len() * 2..end].iter().all(|digit| *digit == b'0'));
  // Ranges that do not fit the file.
  assert!(file::ranges([0, 10, 20, 10], 30).is_ok());
  for bad in [[0, 10, 5, 10], [0, 10, 20, 11], [0, u64::MAX, 20, 10], [0, 10, u64::MAX, 2]] {
    assert!(file::ranges(bad, 30).is_err(), "{bad:?}");
  }
}

/// A large document is digested and signed where it lies, a piece at a time.
#[test]
fn a_large_file_is_signed_in_place() {
  use std::io::Write;
  const SIZE: usize = 50 << 20;
  let folder = tempfile::tempdir().unwrap();
  let path = folder.path().join("large.pdf");
  let prepared = prepared(8192);
  let split = prepared.bytes.len() - 20;
  // The prepared bytes, with filler before the last line to make up the size.
  {
    let mut out = fs::File::create(&path).unwrap();
    out.write_all(&prepared.bytes[..split]).unwrap();
    let filler: Vec<u8> = (0..1 << 20).map(|i| (i * 31 % 251) as u8).collect();
    for _ in 0..SIZE >> 20 {
      out.write_all(&filler).unwrap();
    }
    out.write_all(&prepared.bytes[split..]).unwrap();
  }
  let size = fs::metadata(&path).unwrap().len();
  let byte_range = [0, prepared.byte_range[1], prepared.byte_range[2], size - prepared.byte_range[2]];
  let ranges = file::ranges(byte_range, size).unwrap();
  let signer = person("Ada Lovelace", NewKey::P256, None);

  let started = Instant::now();
  let digest = file::digest(&path, &ranges, Hash::Sha256).unwrap();
  let digesting = started.elapsed();
  let started = Instant::now();
  let signature = cms::sign_reader(file::Covered::open(&path, &ranges).unwrap(), &signer.key, std::slice::from_ref(&signer.cert)).unwrap();
  let signing = started.elapsed();
  let started = Instant::now();
  file::write_signature(&path, prepared.offset, prepared.length, &signature.to_der()).unwrap();
  let writing = started.elapsed();
  let started = Instant::now();
  let check = check_file(&path, &ranges, &signature.to_der(), CADES, None, &Roots(Vec::new()));
  let checking = started.elapsed();
  println!("{} MB: digest {digesting:?}, digest and sign {signing:?}, write in place {writing:?}, verify {checking:?}", size >> 20);
  assert!(check.intact);
  assert_eq!(fs::metadata(&path).unwrap().len(), size);
  assert_eq!(digest.len(), 32);
  // Loose limits: these take well under a second each on an ordinary disk.
  assert!(digesting.as_secs() < 30 && signing.as_secs() < 30 && checking.as_secs() < 30, "too slow");
  assert!(writing.as_secs() < 5, "writing in place should not depend on the file's size");
  // The file is shorter than the ranges say: an error, not a wrong digest.
  assert!(file::digest(&path, &[(0, size + 1)], Hash::Sha256).is_err());
}

fn new_identity(key: &str) -> NewIdentity {
  serde_json::from_value(serde_json::json!({ "name": " Ada Lovelace ", "organization": "Analytical Engines", "unit": "Notes", "email": "ada@example.org", "country": "gb", "years": 2, "key": key })).unwrap()
}

#[test]
fn an_identity_is_made_written_and_read_back() {
  let now = time::now();
  for (key, kind) in [("rsa-2048", super::KeyKind::Rsa), ("rsa-3072", super::KeyKind::Rsa), ("p-256", super::KeyKind::Ecdsa)] {
    let started = Instant::now();
    let made = pfx::create(&new_identity(key), now).unwrap();
    println!("{key}: made in {:?}", started.elapsed());
    let cert = &made.chain[0];
    assert_eq!(cert.key_kind(), Some(kind));
    assert_eq!(cert.key_usage, Some(certs::DIGITAL_SIGNATURE | certs::NON_REPUDIATION));
    assert!(cert.self_issued() && cert.signed_by(cert) == Some(true));
    assert!((cert.not_after - now - 2 * 365 * DAY).abs() < 2 * DAY);
    let identity = cert.identity("file-1".into(), "file", now);
    let json = serde_json::to_value(&identity).unwrap();
    assert_eq!(json["id"], "file-1");
    assert_eq!(json["name"], "Ada Lovelace");
    assert_eq!(json["subject"], "CN=Ada Lovelace, OU=Notes, O=Analytical Engines, C=GB");
    assert_eq!(json["issuer"], json["subject"]);
    assert_eq!(json["email"], "ada@example.org");
    assert_eq!(json["source"], "file");
    assert_eq!(json["selfSigned"], true);
    assert_eq!(json["warnings"], serde_json::json!([]));
    assert_eq!(json["serial"].as_str().unwrap().len(), 32);
    assert_eq!(json["validTo"], time::iso(cert.not_after));
    assert_eq!(json["validFrom"], time::iso(now - 300));
    assert_eq!(json.as_object().unwrap().len(), 11);

    // Written as a .pfx and read back: the same certificate, and a key that signs for it.
    let file = pfx::write(&made, "correct horse").unwrap();
    let back = pfx::read(&file, "correct horse").unwrap();
    assert_eq!(back.chain.len(), 1);
    assert_eq!(back.chain[0].der, cert.der);
    let signature = cms::sign(&keys::sha256(b"document"), &back.key, &back.chain).unwrap().to_der();
    assert!(verify::check_cms(&signature, Some(&|hash: Hash| Ok(hash.digest(b"document")))).unwrap().intact());
    for wrong in ["correct horse ", "", "Correct horse"] {
      assert_eq!(pfx::read(&file, wrong).err().as_deref(), Some("The password is not correct for this file"), "{wrong:?}");
    }
    // A damaged file, and something that is no such file at all.
    assert!(pfx::read(&file[..file.len() / 2], "correct horse").is_err());
    assert!(pfx::read(b"%PDF-1.7", "correct horse").unwrap_err().contains("as a certificate file"));
  }
  // A chain travels with the identity.
  let root = authority("Test Root", None);
  let between = authority("Test Issuing Authority", Some(&root));
  let signer = person("Grace Hopper", NewKey::P256, Some(&between));
  let opened = pfx::Opened { key: signer.key, chain: vec![signer.cert.clone(), between.cert.clone(), root.cert.clone()] };
  let back = pfx::read(&pfx::write(&opened, "pw").unwrap(), "pw").unwrap();
  assert_eq!(back.chain.iter().map(|cert| cert.name()).collect::<Vec<_>>(), ["Grace Hopper", "Test Issuing Authority", "Test Root"]);
  assert!(!signer.cert.identity("x".into(), "file", now).self_signed);
}

#[test]
fn what_cannot_be_made_or_used_is_said() {
  let now = time::now();
  let mut new = new_identity("p-256");
  new.name = "  ".into();
  assert!(pfx::create(&new, now).is_err());
  let mut new = new_identity("p-256");
  new.country = Some("GBR".into());
  assert!(pfx::create(&new, now).unwrap_err().contains("two letters"));
  let mut new = new_identity("p-256");
  new.years = 0.0;
  assert!(pfx::create(&new, now).is_err());
  assert!(serde_json::from_value::<NewIdentity>(serde_json::json!({ "name": "A", "years": 1, "key": "rsa-1024" })).is_err());
  // Only a name is needed.
  let plain: NewIdentity = serde_json::from_value(serde_json::json!({ "name": "A", "years": 1, "key": "p-256" })).unwrap();
  let made = pfx::create(&plain, now).unwrap();
  assert_eq!(made.chain[0].subject_text(), "CN=A");
  assert_eq!(serde_json::to_value(made.chain[0].identity("i".into(), "file", now)).unwrap().get("email"), None);

  // An authority's certificate is not for signing documents, and neither is a web server's.
  let root = authority("Test Root", None);
  assert!(root.cert.warnings(now).iter().any(|warning| warning.contains("not for signatures")));
  let server = certify("www.example.org", MemoryKey::generate(NewKey::P256).unwrap(), Some(&root), false, now - DAY, now + DAY, &["1.3.6.1.5.5.7.3.1"]);
  assert!(server.cert.warnings(now).iter().any(|warning| warning.contains("purpose other than")));
  // A key that does not belong to the certificate is refused before anything is signed.
  let other = MemoryKey::generate(NewKey::Rsa2048).unwrap();
  assert!(cms::sign(&keys::sha256(b"x"), &other, std::slice::from_ref(&server.cert)).is_err());
  // A signature made with another key of the same kind than the certificate's does not check.
  let other = MemoryKey::generate(NewKey::P256).unwrap();
  let signature = cms::sign(&keys::sha256(b"x"), &other, std::slice::from_ref(&server.cert)).unwrap().to_der();
  assert!(!verify::check_cms(&signature, Some(&|hash: Hash| Ok(hash.digest(b"x")))).unwrap().intact());
}

#[test]
fn what_the_page_is_told_has_the_agreed_shape() {
  let signer = person("Ada Lovelace", NewKey::P256, None);
  let document = Document::new(8192);
  document.sign(&signer.key, std::slice::from_ref(&signer.cert));
  let json = serde_json::to_value(document.check(&document.contents(), CADES, None, &Roots(Vec::new()))).unwrap();
  let mut keys: Vec<&str> = json.as_object().unwrap().keys().map(String::as_str).collect();
  keys.sort();
  // claimedTime, timestamp and error are left out when there is nothing to say.
  assert_eq!(keys, ["algorithm", "chain", "intact", "notes", "trust", "trustDetail"]);
  assert_eq!(json["trust"], "untrusted");
  let mut keys: Vec<&str> = json["chain"][0].as_object().unwrap().keys().map(String::as_str).collect();
  keys.sort();
  assert_eq!(keys, ["fingerprint", "issuer", "serial", "subject", "validFrom", "validTo"]);
  let json = serde_json::to_value(SignatureCheck::unreadable("why".into())).unwrap();
  assert_eq!((&json["error"], &json["intact"], &json["trust"]), (&serde_json::json!("why"), &serde_json::json!(false), &serde_json::json!("unknown")));
}

#[test]
fn times_and_numbers() {
  assert_eq!(time::iso(1_700_000_000), "2023-11-14T22:13:20Z");
  assert_eq!(time::iso(0), "1970-01-01T00:00:00Z");
  assert_eq!(time::iso(951_782_400), "2000-02-29T00:00:00Z");
  assert_eq!(time::from_iso("2023-11-14T22:13:20Z"), Some(1_700_000_000));
  assert_eq!(time::from_iso("2023-11-14T23:13:20+01:00"), Some(1_700_000_000));
  assert_eq!(time::from_iso("2023-11-14T17:13:20.250-05:00"), Some(1_700_000_000));
  assert_eq!(time::from_iso("yesterday"), None);
  for at in [0, 1_700_000_000, 2_524_608_000, 4_102_444_800] {
    assert_eq!(time::from_asn1(&ber::read(&time::to_asn1(at)).unwrap().0), Some(at));
    assert_eq!(time::from_asn1(&ber::read(&time::to_generalized(at)).unwrap().0), Some(at));
    assert_eq!(time::from_iso(&time::iso(at)), Some(at));
  }
  // Two-digit years up to 2049; parts of a second and offsets are understood.
  assert_eq!(time::to_asn1(2_524_608_000)[0], 0x18);
  assert_eq!(time::from_asn1(&ber::read(&ber::tlv(0x18, b"20231114221320.123Z")).unwrap().0), Some(1_700_000_000));
  assert_eq!(time::from_asn1(&ber::read(&ber::tlv(0x17, b"2311142313+0100")).unwrap().0), Some(1_700_000_000 - 20));
  assert_eq!(time::from_asn1(&ber::read(&ber::tlv(0x18, b"2023111422")).unwrap().0), None);

  for dotted in ["1.2.840.113549.1.9.16.2.47", "2.5.4.3", "0.9.2342.19200300.100.1.25", "2.16.840.1.101.3.4.2.1"] {
    assert_eq!(ber::read(&ber::oid(dotted)).unwrap().0.oid().unwrap(), dotted);
  }
  assert_eq!(ber::number(&[0, 0, 0x80]), [2, 2, 0, 0x80]);
  assert_eq!(ber::small(0), [2, 1, 0]);
  assert_eq!(ber::read(&ber::small(65537)).unwrap().0.small().unwrap(), 65537);
  let long = ber::octets(&vec![7u8; 70_000]);
  assert_eq!(&long[..5], [4, 0x83, 1, 0x11, 0x70]);
  assert_eq!(ber::read(&long).unwrap().0.body.len(), 70_000);
  // A string of bytes that comes in pieces is joined.
  let pieces = [&[0x24, 0x80][..], &ber::octets(b"ab"), &ber::octets(b"cd"), &[0, 0]].concat();
  assert_eq!(ber::read(&pieces).unwrap().0.octet_string().unwrap(), b"abcd");
}
