//! Certificates: reading one, saying what it is in words, and making one.

use super::ber::{self, Node, Res};
use super::keys::{self, Hash, PublicKey};
use super::{CertificateInfo, Identity, KeyKind, Signer, hex, time};

const COMMON_NAME: &str = "2.5.4.3";
const EMAIL_IN_NAME: &str = "1.2.840.113549.1.9.1";
const KEY_USAGE: &str = "2.5.29.15";
const ALT_NAME: &str = "2.5.29.17";
const BASIC: &str = "2.5.29.19";
const SUBJECT_KEY_ID: &str = "2.5.29.14";
const AUTHORITY_KEY_ID: &str = "2.5.29.35";
const EXTENDED_USAGE: &str = "2.5.29.37";

/// Key usage bits, as the first byte of the extension has them.
pub const DIGITAL_SIGNATURE: u8 = 0x80;
pub const NON_REPUDIATION: u8 = 0x40;
#[cfg(test)]
pub const CERT_SIGN: u8 = 0x04;
#[cfg(test)]
pub const CRL_SIGN: u8 = 0x02;

/// A certificate, taken apart.
#[derive(Clone, Debug)]
pub struct Cert {
  pub der: Vec<u8>,
  tbs: Vec<u8>,
  /// Subject and issuer names, each as its DER.
  pub subject: Vec<u8>,
  pub issuer: Vec<u8>,
  /// The serial number's bytes, without zeros in front; and the number as the certificate writes it.
  pub serial: Vec<u8>,
  pub serial_der: Vec<u8>,
  pub not_before: i64,
  pub not_after: i64,
  /// The public key, as SubjectPublicKeyInfo.
  pub spki: Vec<u8>,
  algorithm: String,
  parameters: Option<Vec<u8>>,
  signature: Vec<u8>,
  /// The first byte of the key usage, when the certificate limits it.
  pub key_usage: Option<u8>,
  pub extended_usage: Option<Vec<String>>,
  pub key_id: Option<Vec<u8>>,
  /// Whether it may issue certificates: it says so, or is of the oldest kind, which says nothing.
  pub authority: bool,
  emails: Vec<String>,
}

fn unreadable() -> String {
  "a certificate is damaged".into()
}

/// Text from one of the kinds of string names are written in.
fn text(node: &Node) -> String {
  match node.tag {
    // Two bytes a character, or four.
    0x1e => String::from_utf16_lossy(&node.body.chunks_exact(2).map(|pair| u16::from_be_bytes([pair[0], pair[1]])).collect::<Vec<_>>()),
    0x1c => node.body.chunks_exact(4).filter_map(|four| char::from_u32(u32::from_be_bytes([four[0], four[1], four[2], four[3]]))).collect(),
    // Latin-1 in practice.
    0x14 => node.body.iter().map(|byte| *byte as char).collect(),
    _ => String::from_utf8_lossy(node.body).into_owned(),
  }
}

/// A name's parts in the order they are written, each with its kind.
fn name_parts(name: &[u8]) -> Vec<(String, String)> {
  let mut parts = Vec::new();
  let Ok(sets) = ber::read(name).and_then(|(node, _)| node.inside(ber::SEQUENCE)) else { return parts };
  for set in sets {
    for pair in set.children().unwrap_or_default() {
      if let Ok([kind, value]) = pair.children().as_deref()
        && let Ok(kind) = kind.oid()
      {
        parts.push((kind, text(value)));
      }
    }
  }
  parts
}

/// A name as text, the most specific part first: "CN=Ada Lovelace, O=Example, C=GB".
pub fn name_text(name: &[u8]) -> String {
  let label = |kind: &str| match kind {
    COMMON_NAME => "CN".to_string(),
    "2.5.4.6" => "C".into(),
    "2.5.4.7" => "L".into(),
    "2.5.4.8" => "ST".into(),
    "2.5.4.10" => "O".into(),
    "2.5.4.11" => "OU".into(),
    "2.5.4.5" => "SERIALNUMBER".into(),
    "2.5.4.4" => "SN".into(),
    "2.5.4.42" => "GN".into(),
    "2.5.4.12" => "T".into(),
    "2.5.4.97" => "organizationIdentifier".into(),
    "0.9.2342.19200300.100.1.25" => "DC".into(),
    EMAIL_IN_NAME => "E".into(),
    other => other.to_string(),
  };
  let escaped = |value: &str| value.chars().flat_map(|c| if matches!(c, ',' | '+' | '"' | '\\' | '<' | '>' | ';' | '=') { vec!['\\', c] } else { vec![c] }).collect::<String>();
  let mut parts: Vec<String> = name_parts(name).iter().map(|(kind, value)| format!("{}={}", label(kind), escaped(value))).collect();
  parts.reverse();
  parts.join(", ")
}

/// A name from its parts, in the order certificates write them (country first, the person last).
pub fn name(parts: &[(&str, &str)]) -> Vec<u8> {
  let sets: Vec<Vec<u8>> = parts
    .iter()
    .map(|(kind, value)| {
      // Countries are always written in the plainest kind of string.
      let value = ber::tlv(if *kind == "2.5.4.6" { 0x13 } else { 0x0c }, value.as_bytes());
      ber::tlv(ber::SET, &ber::sequence(&[&ber::oid(kind), &value]))
    })
    .collect();
  ber::tlv(ber::SEQUENCE, &sets.concat())
}

impl Cert {
  pub fn parse(der: &[u8]) -> Res<Cert> {
    let (whole, _) = ber::read(der).map_err(|_| unreadable())?;
    let outer = whole.inside(ber::SEQUENCE).map_err(|_| unreadable())?;
    let [tbs, algorithm, signature] = outer.as_slice() else { return Err(unreadable()) };
    let mut fields = tbs.inside(ber::SEQUENCE).map_err(|_| unreadable())?;
    // The version is left out of the oldest certificates.
    if fields.first().is_some_and(|first| first.tag == 0xa0) {
      fields.remove(0);
    }
    let [serial, _, issuer, validity, subject, spki, rest @ ..] = fields.as_slice() else { return Err(unreadable()) };
    let times = validity.inside(ber::SEQUENCE).map_err(|_| unreadable())?;
    let [not_before, not_after] = times.as_slice() else { return Err(unreadable()) };
    let algorithm = algorithm.inside(ber::SEQUENCE).map_err(|_| unreadable())?;
    let mut cert = Cert {
      der: whole.raw.to_vec(),
      tbs: tbs.raw.to_vec(),
      subject: subject.raw.to_vec(),
      issuer: issuer.raw.to_vec(),
      serial: serial.number().map_err(|_| unreadable())?.to_vec(),
      serial_der: ber::tlv(ber::INTEGER, serial.body),
      not_before: time::from_asn1(not_before).ok_or_else(unreadable)?,
      not_after: time::from_asn1(not_after).ok_or_else(unreadable)?,
      spki: spki.raw.to_vec(),
      algorithm: algorithm.first().ok_or_else(unreadable)?.oid().map_err(|_| unreadable())?,
      parameters: algorithm.get(1).map(|node| node.raw.to_vec()),
      signature: signature.bits().map_err(|_| unreadable())?.to_vec(),
      key_usage: None,
      extended_usage: None,
      key_id: None,
      authority: !rest.iter().any(|node| node.tag == 0xa3),
      emails: Vec::new(),
    };
    if subject.tag != ber::SEQUENCE || issuer.tag != ber::SEQUENCE || spki.tag != ber::SEQUENCE {
      return Err(unreadable());
    }
    // Extensions: read the few that matter here; one that cannot be read is passed over.
    if let Some(extensions) = rest.iter().find(|node| node.tag == 0xa3).and_then(|node| node.children().ok()).and_then(|inner| inner.first().and_then(|list| list.children().ok())) {
      for extension in extensions {
        let Ok(parts) = extension.children() else { continue };
        let (Some(id), Some(value)) = (parts.first().and_then(|id| id.oid().ok()), parts.last().and_then(|value| value.octet_string().ok())) else { continue };
        let Ok((value, _)) = ber::read(&value) else { continue };
        match id.as_str() {
          KEY_USAGE => cert.key_usage = Some(value.bits().ok().and_then(|bits| bits.first().copied()).unwrap_or(0)),
          SUBJECT_KEY_ID => cert.key_id = value.octet_string().ok(),
          // A sequence that begins with "true" when the certificate is an authority's.
          BASIC => cert.authority = value.children().ok().and_then(|parts| parts.first().map(|first| first.raw == [0x01, 0x01, 0xff])).unwrap_or(false),
          EXTENDED_USAGE => cert.extended_usage = value.children().ok().map(|uses| uses.iter().filter_map(|usage| usage.oid().ok()).collect()),
          // An e-mail address is name number 1 among the other names.
          ALT_NAME => cert.emails.extend(value.children().unwrap_or_default().iter().filter(|name| name.tag == 0x81).map(|name| String::from_utf8_lossy(name.body).into_owned())),
          _ => {}
        }
      }
    }
    Ok(cert)
  }

  pub fn subject_text(&self) -> String {
    name_text(&self.subject)
  }

  pub fn issuer_text(&self) -> String {
    name_text(&self.issuer)
  }

  /// What to call whoever the certificate is for: the common name, or else the whole name.
  pub fn name(&self) -> String {
    name_parts(&self.subject).into_iter().find(|(kind, _)| kind == COMMON_NAME).map(|(_, value)| value).unwrap_or_else(|| self.subject_text())
  }

  pub fn email(&self) -> Option<String> {
    self.emails.first().cloned().or_else(|| name_parts(&self.subject).into_iter().find(|(kind, _)| kind == EMAIL_IN_NAME).map(|(_, value)| value))
  }

  /// Issued to itself, going by the names.
  pub fn self_issued(&self) -> bool {
    self.subject == self.issuer
  }

  pub fn fingerprint(&self) -> String {
    hex(&keys::sha256(&self.der))
  }

  pub fn valid_at(&self, at: i64) -> bool {
    self.not_before <= at && at <= self.not_after
  }

  pub fn key_kind(&self) -> Option<KeyKind> {
    PublicKey::read(&self.spki).ok().map(|key| key.kind())
  }

  /// Whether 'issuer' signed this certificate; None when the signature is of a kind that cannot be checked here.
  pub fn signed_by(&self, issuer: &Cert) -> Option<bool> {
    keys::verify(&issuer.spki, &self.algorithm, self.parameters.as_deref(), None, &|hash: Hash| Ok(hash.digest(&self.tbs)), &self.signature).ok().map(|(_, fits)| fits)
  }

  pub fn info(&self) -> CertificateInfo {
    CertificateInfo {
      subject: self.subject_text(),
      issuer: self.issuer_text(),
      serial: hex(&self.serial),
      valid_from: time::iso(self.not_before),
      valid_to: time::iso(self.not_after),
      fingerprint: self.fingerprint(),
    }
  }

  /// Reasons not to sign with this certificate, in words.
  pub fn warnings(&self, now: i64) -> Vec<String> {
    let mut warnings = Vec::new();
    if now > self.not_after {
      warnings.push(format!("This certificate expired on {}.", time::day(self.not_after)));
    } else if now < self.not_before {
      warnings.push(format!("This certificate is not valid until {}.", time::day(self.not_before)));
    }
    if self.key_usage.is_some_and(|usage| usage & (DIGITAL_SIGNATURE | NON_REPUDIATION) == 0) {
      warnings.push("This certificate is not meant for signing: its key usage does not allow signatures.".into());
    }
    // Any purpose, e-mail, document signing (the standard one, Microsoft's and Adobe's).
    const FOR_DOCUMENTS: [&str; 5] = ["2.5.29.37.0", "1.3.6.1.5.5.7.3.4", "1.3.6.1.5.5.7.3.36", "1.3.6.1.4.1.311.10.3.12", "1.2.840.113583.1.1.5"];
    if self.extended_usage.as_ref().is_some_and(|uses| !uses.iter().any(|usage| FOR_DOCUMENTS.contains(&usage.as_str()))) {
      warnings.push("This certificate was issued for another purpose than signing documents or e-mail; other programs may not accept signatures made with it.".into());
    }
    if self.key_kind().is_none() {
      warnings.push("This certificate's key is of a kind this version cannot sign with.".into());
    }
    warnings
  }

  pub fn identity(&self, id: String, source: &'static str, now: i64) -> Identity {
    Identity {
      id,
      name: self.name(),
      subject: self.subject_text(),
      issuer: self.issuer_text(),
      email: self.email(),
      serial: hex(&self.serial),
      valid_from: time::iso(self.not_before),
      valid_to: time::iso(self.not_after),
      source,
      self_signed: self.self_issued() && self.signed_by(self) != Some(false),
      warnings: self.warnings(now),
    }
  }
}

/// What a new certificate is to say.
pub struct CertSpec<'a> {
  /// The subject's name in DER (see 'name').
  pub subject: &'a [u8],
  /// The subject's public key, as SubjectPublicKeyInfo.
  pub spki: &'a [u8],
  pub not_before: i64,
  pub not_after: i64,
  /// Whether it may sign other certificates.
  pub authority: bool,
  pub key_usage: u8,
  pub email: Option<&'a str>,
  pub extended_usage: &'a [&'a str],
}

/// Make a certificate, signed by 'signer': the key of 'issuer', or the
/// subject's own key when there is no issuer (a self-signed certificate).
pub fn make(spec: &CertSpec, issuer: Option<&Cert>, signer: &dyn Signer) -> Res<Vec<u8>> {
  let algorithm = match signer.kind() {
    KeyKind::Rsa => ber::algorithm(keys::SHA256_WITH_RSA, true),
    KeyKind::Ecdsa => ber::algorithm(keys::ECDSA_WITH_SHA256, false),
  };
  let mut serial = [0u8; 16];
  keys::random(&mut serial)?;
  serial[0] = serial[0] & 0x7f | 0x40;
  let extension = |id: &str, critical: bool, value: Vec<u8>| {
    let critical = if critical { vec![0x01, 0x01, 0xff] } else { Vec::new() };
    ber::sequence(&[&ber::oid(id), &critical, &ber::octets(&value)])
  };
  let key = ber::read(spec.spki)?.0.inside(ber::SEQUENCE)?.get(1).ok_or_else(unreadable)?.bits()?.to_vec();
  let mut extensions = vec![
    extension(BASIC, true, if spec.authority { ber::sequence(&[&[0x01, 0x01, 0xff]]) } else { ber::sequence(&[]) }),
    // One byte of usage bits, the last of them unused.
    extension(KEY_USAGE, true, ber::tlv(0x03, &[spec.key_usage.trailing_zeros().min(7) as u8, spec.key_usage])),
    extension(SUBJECT_KEY_ID, false, ber::octets(&Hash::Sha1.digest(&key))),
  ];
  if let Some(key_id) = issuer.and_then(|issuer| issuer.key_id.as_ref()) {
    extensions.push(extension(AUTHORITY_KEY_ID, false, ber::sequence(&[&ber::tlv(0x80, key_id)])));
  }
  if let Some(email) = spec.email {
    extensions.push(extension(ALT_NAME, false, ber::sequence(&[&ber::tlv(0x81, email.as_bytes())])));
  }
  if !spec.extended_usage.is_empty() {
    extensions.push(extension(EXTENDED_USAGE, false, ber::tlv(ber::SEQUENCE, &spec.extended_usage.iter().map(|usage| ber::oid(usage)).collect::<Vec<_>>().concat())));
  }
  let tbs = ber::sequence(&[
    &ber::tagged(0, &ber::small(2)),
    &ber::number(&serial),
    &algorithm,
    issuer.map_or(spec.subject, |issuer| &issuer.subject),
    &ber::sequence(&[&time::to_asn1(spec.not_before), &time::to_asn1(spec.not_after)]),
    spec.subject,
    spec.spki,
    &ber::tagged(3, &ber::tlv(ber::SEQUENCE, &extensions.concat())),
  ]);
  let signature = signer.sign_sha256(&keys::sha256(&tbs))?;
  Ok(ber::sequence(&[&tbs, &algorithm, &ber::bits(&signature)]))
}
