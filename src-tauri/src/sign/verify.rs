//! Checking a signature: is what was signed unchanged, who signed, and
//! does their certificate lead to an authority the trust store accepts.

use std::cell::RefCell;
use std::collections::HashMap;

use super::ber::{self, Node, Res};
use super::certs::Cert;
use super::keys::{self, Hash};
use super::{SignatureCheck, TimestampInfo, Trust, TrustStore, cms, time, tsp};

/// The digest of the bytes a signature covers, for the digest it uses.
pub type Covered<'a> = &'a dyn Fn(Hash) -> Res<Vec<u8>>;

type Attributes = Vec<(String, Vec<Vec<u8>>)>;

fn attributes(node: &Node) -> Res<Attributes> {
  let mut all = Vec::new();
  for attribute in node.children()? {
    let parts = attribute.inside(ber::SEQUENCE)?;
    let [kind, values] = parts.as_slice() else { return Err("it is damaged".into()) };
    all.push((kind.oid()?, values.children()?.iter().map(|value| value.to_der()).collect()));
  }
  Ok(all)
}

fn first<'a>(attributes: &'a Attributes, kind: &str) -> Option<&'a Vec<u8>> {
  attributes.iter().find(|(id, _)| id == kind).and_then(|(_, values)| values.first())
}

/// What a CMS signature by itself was found to be.
pub struct Core {
  /// The digest in the signature is that of the content.
  pub digest_fits: bool,
  /// The signature fits the signer's key.
  pub signature_fits: bool,
  /// Such as "SHA-256 with RSA (2048 bits)".
  pub words: String,
  pub signer: Cert,
  /// Every certificate the signature carries.
  pub certificates: Vec<Cert>,
  pub value: Vec<u8>,
  /// The signing-time attribute, if there is one.
  pub claimed: Option<i64>,
  /// A time authority's token over the signature value.
  pub token: Option<Vec<u8>>,
  pub content_type: String,
  /// Content carried inside the signature.
  pub content: Option<Vec<u8>>,
  pub notes: Vec<String>,
}

impl Core {
  pub fn intact(&self) -> bool {
    self.digest_fits && self.signature_fits
  }
}

/// Read a CMS SignedData and check its signature. 'covered' stands for
/// content kept outside the signature; content inside it takes precedence.
pub fn check_cms(contents: &[u8], covered: Option<Covered>) -> Res<Core> {
  let damaged = || "it is damaged".to_string();
  // Whatever follows the signature itself (the padding a document leaves) is passed over.
  let (outer, _) = ber::read(contents)?;
  let outer = outer.inside(ber::SEQUENCE)?;
  let [kind, wrapped] = outer.as_slice() else { return Err(damaged()) };
  if kind.oid()? != cms::SIGNED_DATA {
    return Err("it is not a signature (CMS signed data)".into());
  }
  let inner = wrapped.children()?;
  let fields = inner.first().ok_or_else(damaged)?.inside(ber::SEQUENCE)?;
  let [_version, _digests, content, rest @ ..] = fields.as_slice() else { return Err(damaged()) };
  let content = content.inside(ber::SEQUENCE)?;
  let content_type = content.first().ok_or_else(damaged)?.oid()?;
  let inside = match content.get(1) {
    Some(wrapped) => Some(wrapped.children()?.first().ok_or_else(damaged)?.octet_string()?),
    None => None,
  };
  // Certificates that cannot be read are passed over: the signer's own must be readable.
  let certificates: Vec<Cert> = match rest.iter().find(|node| node.tag == 0xa0) {
    Some(set) => set.children()?.iter().filter(|node| node.tag == ber::SEQUENCE).filter_map(|node| Cert::parse(node.raw).ok()).collect(),
    None => Vec::new(),
  };
  let signers = rest.last().filter(|node| node.tag == ber::SET).ok_or_else(damaged)?.children()?;
  let fields = signers.first().ok_or("it does not name a signer")?.inside(ber::SEQUENCE)?;
  let [_version, who, digest_algorithm, rest @ ..] = fields.as_slice() else { return Err(damaged()) };
  let (signed, rest) = match rest.first() {
    Some(node) if node.tag == 0xa0 => (Some(node), &rest[1..]),
    _ => (None, rest),
  };
  let [algorithm, value, rest @ ..] = rest else { return Err(damaged()) };
  let unsigned = match rest.first() {
    Some(node) if node.tag == 0xa1 => attributes(node)?,
    _ => Vec::new(),
  };
  let value = value.octet_string()?;

  // The signer's certificate: named by issuer and serial number, or by its key identifier.
  let signer = if who.tag == ber::SEQUENCE {
    let parts = who.children()?;
    let [issuer, serial] = parts.as_slice() else { return Err(damaged()) };
    let (issuer, serial) = (issuer.to_der(), serial.number()?);
    certificates.iter().find(|cert| cert.issuer == issuer && cert.serial == serial)
  } else {
    let id = who.octets()?;
    certificates.iter().find(|cert| cert.key_id.as_ref() == Some(&id))
  };
  let signer = signer.ok_or("the signer's certificate is not in the signature")?.clone();

  let digest_id = digest_algorithm.inside(ber::SEQUENCE)?.first().ok_or_else(damaged)?.oid()?;
  let hash = Hash::from_oid(&digest_id).ok_or_else(|| format!("it uses a digest that this version cannot examine ({digest_id})"))?;
  // Digests of the content, kept: reading a large document twice costs time.
  let kept: RefCell<HashMap<Hash, Vec<u8>>> = RefCell::default();
  let of_content = |hash: Hash| -> Res<Vec<u8>> {
    if let Some(digest) = kept.borrow().get(&hash) {
      return Ok(digest.clone());
    }
    let digest = match (&inside, covered) {
      (Some(content), _) => hash.digest(content),
      (None, Some(covered)) => covered(hash)?,
      (None, None) => return Err("it does not contain the signed content".into()),
    };
    kept.borrow_mut().insert(hash, digest.clone());
    Ok(digest)
  };

  let mut notes = Vec::new();
  let algorithm = algorithm.inside(ber::SEQUENCE)?;
  let algorithm_id = algorithm.first().ok_or_else(damaged)?.oid()?;
  let parameters = algorithm.get(1).map(|node| node.to_der());
  let mut claimed = None;
  let (digest_fits, made, signature_fits) = match signed {
    Some(signed) => {
      let signed_attributes = attributes(signed)?;
      let stated = first(&signed_attributes, cms::MESSAGE_DIGEST).ok_or("it does not give the digest of the signed content")?;
      let digest_fits = ber::read(stated)?.0.octet_string()? == of_content(hash)?;
      // What was signed is these attributes as a set, byte for byte as they are in the signature.
      let mut as_set = signed.to_der();
      as_set[0] = ber::SET;
      let (made, mut fits) = keys::verify(&signer.spki, &algorithm_id, parameters.as_deref(), Some(hash), &|hash: Hash| Ok(hash.digest(&as_set)), &value)?;
      // When the signature says which certificate signed, it must be the one found.
      let named = [(cms::SIGNING_CERTIFICATE_V2, Hash::Sha256), (cms::SIGNING_CERTIFICATE, Hash::Sha1)].into_iter().find_map(|(kind, usual)| Some((first(&signed_attributes, kind)?, usual)));
      if let Some((named, usual)) = named
        && let Some(same) = names_certificate(named, usual, &signer)
        && !same
      {
        fits = false;
        notes.push("The signature names a certificate that is different from the certificate that signed it.".into());
      }
      // And the kind of content it says it signs must be the kind it comes with.
      if first(&signed_attributes, cms::CONTENT_TYPE).is_none_or(|stated| ber::read(stated).ok().and_then(|(kind, _)| kind.oid().ok()).as_deref() != Some(content_type.as_str())) {
        fits = false;
        notes.push("The signature identifies a type of content that is different from its content.".into());
      }
      claimed = first(&signed_attributes, cms::SIGNING_TIME).and_then(|value| time::from_asn1(&ber::read(value).ok()?.0));
      (digest_fits, made, fits)
    }
    // With no attributes the signature is over the content itself.
    None => {
      let (made, fits) = keys::verify(&signer.spki, &algorithm_id, parameters.as_deref(), Some(hash), &of_content, &value)?;
      (true, made, fits)
    }
  };
  if hash == Hash::Sha1 || made.hash == Hash::Sha1 {
    notes.push("The signature uses SHA-1, which is weak. It does not prove that the document did not change.".into());
  }
  if let Some(bits) = made.rsa_bits.filter(|bits| *bits < 2048) {
    notes.push(format!("The signer's RSA key has {bits} bits. This is weak by current standards."));
  }
  if signers.len() > 1 {
    notes.push(format!("The signature has {} signers. The program examined only the first signer.", signers.len()));
  }
  Ok(Core { digest_fits, signature_fits, words: made.words, signer, certificates, value, claimed, token: first(&unsigned, cms::TIMESTAMP_TOKEN).cloned(), content_type, content: inside, notes })
}

/// Whether a signing-certificate attribute names 'cert'; None when it cannot be told.
fn names_certificate(attribute: &[u8], usual: Hash, cert: &Cert) -> Option<bool> {
  let list = ber::read(attribute).ok()?.0.inside(ber::SEQUENCE).ok()?;
  let entry = list.first()?.inside(ber::SEQUENCE).ok()?;
  let entry = entry.first()?.inside(ber::SEQUENCE).ok()?;
  // Version 2 may name its digest first; left out, it is SHA-256.
  let (hash, digest) = match entry.as_slice() {
    [algorithm, digest, ..] if algorithm.tag == ber::SEQUENCE => (Hash::from_oid(&algorithm.children().ok()?.first()?.oid().ok()?)?, digest),
    [digest, ..] => (usual, digest),
    _ => return None,
  };
  Some(digest.octet_string().ok()? == hash.digest(&cert.der))
}

/// The certificate and those above it, as far as 'pool' has them and each is signed by the next.
fn chain(leaf: &Cert, pool: &[Cert], notes: &mut Vec<String>) -> Vec<Cert> {
  let mut chain = vec![leaf.clone()];
  while chain.len() < 12 {
    let top = chain.last().unwrap();
    if top.self_issued() {
      if top.signed_by(top) == Some(false) {
        notes.push(format!("{}'s certificate shows itself as its issuer, but its signature is not correct.", top.name()));
      }
      break;
    }
    let named: Vec<&Cert> = pool.iter().filter(|cert| cert.subject == top.issuer && !chain.iter().any(|have| have.der == cert.der)).collect();
    let candidates: Vec<&Cert> = named.iter().copied().filter(|cert| cert.authority).collect();
    // The issuer is the one whose key signed it; failing that, one whose signature is of a kind that cannot
    // be checked here, which is said and left to the trust store to judge.
    let issuer = candidates.iter().find(|cert| top.signed_by(cert) == Some(true)).or_else(|| {
      let unchecked = candidates.iter().find(|cert| top.signed_by(cert).is_none())?;
      notes.push(format!("This version cannot examine the signature method of {}'s certificate. It did not examine the link to {}.", top.name(), unchecked.name()));
      Some(unchecked)
    });
    match issuer {
      Some(issuer) => chain.push((*issuer).clone()),
      None => {
        if !candidates.is_empty() {
          notes.push(format!("The issuer certificate in the signature did not sign {}'s certificate.", top.name()));
        } else if !named.is_empty() {
          notes.push(format!("{}'s certificate names an issuer certificate that cannot issue certificates.", top.name()));
        }
        break;
      }
    }
  }
  chain
}

const NO_REVOCATION: &str = "The program did not examine revocation. This version cannot tell if the issuer revoked a certificate.";

/// Whether the chain was valid at the time and leads somewhere trusted.
fn judge(chain: &[Cert], at: i64, basis: &str, store: &dyn TrustStore) -> (Trust, String) {
  let when = format!("on {} ({basis})", time::day(at));
  if let Some(cert) = chain.iter().find(|cert| !cert.valid_at(at)) {
    let detail = format!("{}'s certificate was not valid {when}. It is valid from {} to {}. {NO_REVOCATION}", cert.name(), time::day(cert.not_before), time::day(cert.not_after));
    return (Trust::Expired, detail);
  }
  let answer = store.check(&chain.iter().map(|cert| cert.der.clone()).collect::<Vec<_>>(), at);
  (answer.trust, format!("{} The program examined the certificate {when}. {NO_REVOCATION}", answer.detail))
}

/// Check one signature of a document. 'covered' gives the digest of the
/// bytes the signature's /ByteRange covers; 'contents' is the signature
/// (/Contents, with or without its padding); 'stated' is the time the
/// document itself gives for the signature (/M), if any. Nothing in the
/// input can make this fail otherwise than by an 'error' in the result.
pub fn verify(covered: Covered, contents: &[u8], sub_filter: &str, stated: Option<i64>, store: &dyn TrustStore, now: i64) -> SignatureCheck {
  // The libraries underneath are not expected to panic on bad input; if one ever does, it is an unreadable signature and no more.
  let outcome = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| checked(covered, contents, sub_filter, stated, store, now)));
  match outcome {
    Ok(Ok(check)) => check,
    Ok(Err(why)) => SignatureCheck::unreadable(format!("The program cannot read the signature: {why}.")),
    Err(_) => SignatureCheck::unreadable("The program cannot read the signature: it is damaged.".into()),
  }
}

fn checked(covered: Covered, contents: &[u8], sub_filter: &str, stated: Option<i64>, store: &dyn TrustStore, now: i64) -> Res<SignatureCheck> {
  let mut core = match sub_filter {
    "adbe.pkcs7.detached" | "ETSI.CAdES.detached" => {
      let core = check_cms(contents, Some(covered))?;
      if core.content.is_some() {
        return Err("it contains its own content, but a signature of this type must sign the bytes of the document".into());
      }
      core
    }
    // The signature signs a SHA-1 digest of the document that it carries inside.
    "adbe.pkcs7.sha1" => {
      let mut core = check_cms(contents, None)?;
      core.digest_fits = core.digest_fits && core.content.as_ref() == Some(&covered(Hash::Sha1)?);
      if !core.notes.iter().any(|note| note.contains("SHA-1")) {
        core.notes.push("The signature uses SHA-1 to connect to the document, which is weak. It does not prove that the document did not change.".into());
      }
      core
    }
    // A timestamp over the whole document.
    "ETSI.RFC3161" => check_cms(contents, None)?,
    "adbe.x509.rsa_sha1" => return Err("it has an old type (adbe.x509.rsa_sha1) that this version does not examine".into()),
    other => return Err(format!("it has a type ({other}) that this version does not examine")),
  };
  let mut notes = std::mem::take(&mut core.notes);
  let mut timestamp = None;
  let mut proven = None;

  if sub_filter == "ETSI.RFC3161" {
    let stamp = core.content.as_ref().filter(|_| core.content_type == tsp::TST_INFO).ok_or("it is not a timestamp").and_then(|content| tsp::Stamp::parse(content).map_err(|_| "its timestamp is damaged"))?;
    let hash = stamp.hash.ok_or("its timestamp uses a digest that this version cannot examine")?;
    core.digest_fits = core.digest_fits && stamp.imprint == covered(hash)?;
    timestamp = Some(TimestampInfo { time: time::iso(stamp.time), authority: core.signer.name(), intact: core.intact() });
    proven = core.intact().then_some(stamp.time);
  } else if let Some(token) = &core.token {
    // A time authority's token inside the signature: it must be whole and be about this very signature.
    match check_cms(token, None).and_then(|inner| Ok((tsp::Stamp::parse(inner.content.as_deref().ok_or("it is damaged")?)?, inner))) {
      Ok((stamp, inner)) => {
        let intact = inner.intact() && inner.content_type == tsp::TST_INFO && stamp.hash.is_some_and(|hash| hash.digest(&core.value) == stamp.imprint);
        timestamp = Some(TimestampInfo { time: time::iso(stamp.time), authority: inner.signer.name(), intact });
        if intact {
          proven = Some(stamp.time);
          let mut ignored = Vec::new();
          let above = chain(&inner.signer, &inner.certificates, &mut ignored);
          let (trust, detail) = judge(&above, stamp.time, "the time of the timestamp", store);
          if trust != Trust::Trusted {
            notes.push(format!("This computer does not trust the certificate of the timestamp authority. Thus the time of the timestamp comes from an unknown authority. {detail}"));
          }
        } else {
          notes.push("The signature has a timestamp, but the timestamp does not agree with the signature, or it changed. The program did not use its time.".into());
        }
      }
      Err(why) => notes.push(format!("The program cannot read the timestamp of the signature: {why}.")),
    }
  }

  // The time the certificates are judged at: proven by a timestamp, else as claimed, else now.
  let claimed = core.claimed.or(stated);
  let (at, basis) = match (proven, claimed) {
    (Some(at), _) => (at, "the time of its timestamp"),
    (None, Some(at)) => (at, "the time from the signer's computer, which is not proven"),
    (None, None) => (now, "today, because the signature gives no time"),
  };
  let above = chain(&core.signer, &core.certificates, &mut notes);
  let (trust, trust_detail) = judge(&above, at, basis, store);
  if !core.digest_fits {
    notes.insert(0, "The document changed after the signature. The signed bytes are different now.".into());
  } else if !core.signature_fits {
    notes.insert(0, "The signature does not agree with the signer's certificate. It changed, or the key of this certificate did not create it.".into());
  }
  Ok(SignatureCheck {
    intact: core.intact(),
    trust,
    trust_detail,
    chain: above.iter().map(Cert::info).collect(),
    algorithm: core.words.clone(),
    claimed_time: core.claimed.map(time::iso),
    timestamp,
    notes,
    error: None,
  })
}
