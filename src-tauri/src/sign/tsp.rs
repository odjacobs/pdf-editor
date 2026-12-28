//! Timestamps from a time authority (RFC 3161): the request, the one HTTP
//! exchange, and checking what comes back. No address is built in: nothing
//! is ever sent unless the caller passes the address of an authority.

use std::time::Duration;

use super::ber::{self, Res};
use super::keys::{self, Hash};
use super::verify;

pub const TST_INFO: &str = "1.2.840.113549.1.9.16.1.4";

/// What a timestamp token states.
pub struct Stamp {
  /// The digest the imprint was made with, when it is one known here.
  pub hash: Option<Hash>,
  /// The digest of what was stamped.
  pub imprint: Vec<u8>,
  pub time: i64,
  /// The number the request gave, sent back.
  pub nonce: Option<Vec<u8>>,
}

impl Stamp {
  /// From a token's content (TSTInfo).
  pub fn parse(der: &[u8]) -> Res<Stamp> {
    let damaged = || "the timestamp is damaged".to_string();
    let fields = ber::read(der)?.0.inside(ber::SEQUENCE)?;
    let [_version, _policy, imprint, _serial, time, rest @ ..] = fields.as_slice() else { return Err(damaged()) };
    let imprint = imprint.inside(ber::SEQUENCE)?;
    let [algorithm, digest] = imprint.as_slice() else { return Err(damaged()) };
    Ok(Stamp {
      hash: Hash::from_oid(&algorithm.inside(ber::SEQUENCE)?.first().ok_or_else(damaged)?.oid()?),
      imprint: digest.octet_string()?,
      time: super::time::from_asn1(time).ok_or_else(damaged)?,
      nonce: rest.iter().find(|node| node.tag == ber::INTEGER).and_then(|node| node.number().ok()).map(<[u8]>::to_vec),
    })
  }
}

/// A request to stamp a signature value, and the number that must come back with the answer.
pub fn request(signature_value: &[u8]) -> Res<(Vec<u8>, Vec<u8>)> {
  let mut nonce = [0u8; 8];
  keys::random(&mut nonce)?;
  nonce[0] = nonce[0] & 0x7f | 0x40;
  let imprint = ber::sequence(&[&ber::algorithm(keys::SHA256, true), &ber::octets(&keys::sha256(signature_value))]);
  // Version 1; the imprint; the number; and "send your certificate along".
  Ok((ber::sequence(&[&ber::small(1), &imprint, &ber::number(&nonce), &[0x01, 0x01, 0xff]]), nonce.to_vec()))
}

/// A token that was checked, and the time it states.
pub struct Token {
  pub der: Vec<u8>,
  pub time: i64,
}

/// Check an authority's answer to 'request': that it grants the stamp,
/// that the stamp is about this signature value and answers this request,
/// and that the token's own signature is whole.
pub fn accept(response: &[u8], signature_value: &[u8], nonce: &[u8]) -> Res<Token> {
  let unreadable = || "the program cannot read the answer of the timestamp authority".to_string();
  let fields = ber::read(response).and_then(|(node, _)| node.inside(ber::SEQUENCE)).map_err(|_| unreadable())?;
  let status = fields.first().and_then(|status| status.inside(ber::SEQUENCE).ok()).ok_or_else(unreadable)?;
  let code = status.first().and_then(|code| code.small().ok()).ok_or_else(unreadable)?;
  // 0 is granted, 1 granted with changes that do not matter here.
  if code > 1 {
    let said: Vec<String> = status.get(1).filter(|text| text.tag == ber::SEQUENCE).and_then(|text| text.children().ok()).unwrap_or_default().iter().map(|line| String::from_utf8_lossy(line.body).into_owned()).collect();
    let meaning = match code {
      2 => "the timestamp authority rejected the request",
      3 => "the timestamp authority did not answer the request yet",
      _ => "the timestamp authority did not give a timestamp",
    };
    return Err(if said.is_empty() { meaning.to_string() } else { format!("{meaning} (its message: {})", said.join("; ")) });
  }
  let token = fields.get(1).ok_or("the answer of the timestamp authority has no timestamp")?;
  let core = verify::check_cms(token.raw, None).map_err(|why| format!("the program cannot read the timestamp: {why}"))?;
  if core.content_type != TST_INFO {
    return Err("the answer of the timestamp authority is not a timestamp".into());
  }
  let stamp = Stamp::parse(core.content.as_deref().unwrap_or_default())?;
  if stamp.hash != Some(Hash::Sha256) || stamp.imprint != keys::sha256(signature_value) {
    return Err("the timestamp is not for this signature".into());
  }
  if stamp.nonce.as_deref() != Some(ber::read(&ber::number(nonce))?.0.number()?) {
    return Err("the timestamp does not agree with this request".into());
  }
  if !core.intact() {
    return Err("the signature of the timestamp is not correct".into());
  }
  Ok(Token { der: token.to_der(), time: stamp.time })
}

/// Ask the time authority at 'url' to stamp a signature value.
pub fn fetch(url: &str, signature_value: &[u8]) -> Res<Token> {
  let (request, nonce) = request(signature_value)?;
  accept(&post(url, &request)?, signature_value, &nonce)
}

/// The one HTTP exchange: the request goes out, the answer comes back.
fn post(url: &str, request: &[u8]) -> Res<Vec<u8>> {
  let url = url.trim();
  if !(url.starts_with("http://") || url.starts_with("https://")) {
    return Err("the address of the timestamp authority must start with http:// or https://".into());
  }
  // Certificates of https authorities are checked the way the system checks them.
  // rustls marks its ring provider as deprecated because it has no post-quantum key exchange. It is used all
  // the same: the other provider (aws-lc) is a large C library whose build failed on Windows when it was tried,
  // and what travels here is a digest going out and a signed token coming back, neither of them secret.
  #[allow(deprecated)]
  let tls = ureq::tls::TlsConfig::builder()
    .provider(ureq::tls::TlsProvider::Rustls)
    .unversioned_rustls_crypto_provider(std::sync::Arc::new(rustls::crypto::ring::default_provider()))
    .root_certs(ureq::tls::RootCerts::PlatformVerifier)
    .build();
  let agent: ureq::Agent = ureq::Agent::config_builder().timeout_global(Some(Duration::from_secs(30))).http_status_as_error(false).max_redirects(3).tls_config(tls).build().into();
  let mut response = agent
    .post(url)
    .header("Content-Type", "application/timestamp-query")
    .header("Accept", "application/timestamp-reply")
    .send(request)
    .map_err(|e| format!("the program cannot connect to the timestamp authority ({e})"))?;
  let status = response.status().as_u16();
  if status != 200 {
    return Err(format!("the timestamp authority sent an error (HTTP {status})"));
  }
  response.body_mut().with_config().limit(1 << 20).read_to_vec().map_err(|e| format!("the program cannot read the answer of the timestamp authority ({e})"))
}
