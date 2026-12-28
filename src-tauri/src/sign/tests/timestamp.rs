//! Timestamps, against a time authority that the test runs itself on 127.0.0.1.

use std::io::{Read, Write};
use std::net::TcpListener;
use std::sync::Arc;
use std::thread::JoinHandle;

use super::super::keys::{self, MemoryKey};
use super::super::{NewKey, Trust, ber, cms, time, tsp};
use super::{CADES, DAY, Document, Made, Roots, authority, certify, person};

/// How the authority answers.
#[derive(Clone, Copy)]
pub enum Answer {
  Good,
  /// A stamp for something else than what was asked.
  WrongImprint,
  /// A stamp that does not carry the number of the request.
  WrongNonce,
  Refuse,
  /// The stamp's signature is spoiled.
  Spoiled,
  /// Not a timestamp answer at all.
  Nonsense,
}

pub struct Authority {
  pub root: Made,
  stamper: Made,
  /// The time it puts in its stamps.
  pub at: i64,
}

impl Authority {
  pub fn new(at: i64) -> Authority {
    let root = authority("Test Time Root", None);
    let now = time::now();
    let stamper = certify("Test Time Authority", MemoryKey::generate(NewKey::P256).unwrap(), Some(&root), false, now - 3650 * DAY, now + 3650 * DAY, &["1.3.6.1.5.5.7.3.8"]);
    Authority { root, stamper, at }
  }

  /// A token saying that the digest 'imprint' existed at the authority's time.
  pub fn token(&self, imprint: &[u8], nonce: Option<&[u8]>) -> Vec<u8> {
    let info = ber::sequence(&[
      &ber::small(1),
      &ber::oid("1.2.3.4.1"),
      &ber::sequence(&[&ber::algorithm(keys::SHA256, true), &ber::octets(imprint)]),
      &ber::small(4711),
      &time::to_generalized(self.at),
      &nonce.map(ber::number).unwrap_or_default(),
    ]);
    cms::build(tsp::TST_INFO, Some(&info), &keys::sha256(&info), &self.stamper.key, &[self.stamper.cert.clone(), self.root.cert.clone()]).unwrap().to_der()
  }

  /// The answer to a request, as RFC 3161 has it.
  fn answer(&self, request: &[u8], answer: Answer) -> Vec<u8> {
    let fields = ber::read(request).unwrap().0.inside(ber::SEQUENCE).unwrap();
    assert_eq!(fields[0].small().unwrap(), 1, "the request's version");
    let imprint = fields[1].inside(ber::SEQUENCE).unwrap();
    assert_eq!(imprint[0].inside(ber::SEQUENCE).unwrap()[0].oid().unwrap(), keys::SHA256);
    let mut digest = imprint[1].octet_string().unwrap();
    let mut nonce = fields[2].number().unwrap().to_vec();
    assert_eq!(fields[3].raw, [1, 1, 0xff], "the request asks for the authority's certificate");
    let granted = ber::sequence(&[&ber::small(0)]);
    match answer {
      Answer::Refuse => return ber::sequence(&[&ber::sequence(&[&ber::small(2), &ber::sequence(&[&ber::tlv(0x0c, b"not today")])])]),
      Answer::Nonsense => return b"<html>Not here</html>".to_vec(),
      Answer::WrongImprint => digest[0] ^= 1,
      Answer::WrongNonce => nonce[0] ^= 1,
      Answer::Good | Answer::Spoiled => {}
    }
    let mut token = self.token(&digest, Some(&nonce));
    if matches!(answer, Answer::Spoiled) {
      let last = token.len() - 1;
      token[last] ^= 1;
    }
    ber::sequence(&[&granted, &token])
  }
}

/// Serve one request on a port of this computer. Gives the address, and what the request looked like once it has come.
pub fn serve(authority: Arc<Authority>, answer: Answer) -> (String, JoinHandle<String>) {
  let listener = TcpListener::bind("127.0.0.1:0").unwrap();
  let address = format!("http://{}/stamp", listener.local_addr().unwrap());
  let served = std::thread::spawn(move || {
    let (mut stream, _) = listener.accept().unwrap();
    let mut received = Vec::new();
    let mut buffer = [0u8; 4096];
    // The head of the request, then as many bytes of body as it announces.
    let (head, body) = loop {
      let count = stream.read(&mut buffer).unwrap();
      assert!(count > 0, "the request ended early");
      received.extend_from_slice(&buffer[..count]);
      let Some(end) = received.windows(4).position(|window| window == b"\r\n\r\n") else { continue };
      let head = String::from_utf8_lossy(&received[..end]).to_lowercase();
      let length: usize = head.lines().find_map(|line| line.strip_prefix("content-length:")).expect("a content length").trim().parse().unwrap();
      if received.len() >= end + 4 + length {
        break (head, received[end + 4..end + 4 + length].to_vec());
      }
    };
    let reply = authority.answer(&body, answer);
    let kind = if matches!(answer, Answer::Nonsense) { "text/html" } else { "application/timestamp-reply" };
    stream.write_all(format!("HTTP/1.1 200 OK\r\nContent-Type: {kind}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", reply.len()).as_bytes()).unwrap();
    stream.write_all(&reply).unwrap();
    head
  });
  (address, served)
}

#[test]
fn a_timestamp_is_fetched_checked_and_carried() {
  let now = time::now();
  // The authority's clock stands a little over a year back, when the signer's certificate was still good.
  let authority = Arc::new(Authority::new(now - 400 * DAY));
  let root = super::authority("Test Root", None);
  let signer = certify("Ada Lovelace", MemoryKey::generate(NewKey::Rsa2048).unwrap(), Some(&root), false, now - 500 * DAY, now - 300 * DAY, &[]);
  let document = Document::new(8192);
  let mut signature = document.prepared_signature(&signer, &root);

  let (address, served) = serve(authority.clone(), Answer::Good);
  let token = tsp::fetch(&address, signature.value()).unwrap();
  let head = served.join().unwrap();
  assert!(head.starts_with("post /stamp http/1.1"), "{head}");
  assert!(head.contains("content-type: application/timestamp-query"), "{head}");
  assert_eq!(token.time, authority.at);
  signature.add_timestamp(&token.der);
  document.write(&signature.to_der());
  let contents = document.contents();

  // Both roots known: whole, stamped, and judged as of the stamp's time, when the certificate was valid.
  let both = Roots(vec![root.cert.der.clone(), authority.root.cert.der.clone()]);
  let check = document.check(&contents, CADES, None, &both);
  assert_eq!(check.error, None);
  assert_eq!((check.intact, check.trust), (true, Trust::Trusted), "{}", check.trust_detail);
  let stamp = check.timestamp.clone().unwrap();
  assert_eq!((stamp.time.as_str(), stamp.authority.as_str(), stamp.intact), (time::iso(authority.at).as_str(), "Test Time Authority", true));
  assert!(check.trust_detail.contains("the time of its timestamp"), "{}", check.trust_detail);
  assert!(check.notes.is_empty(), "{:?}", check.notes);
  assert_eq!(serde_json::to_value(&check).unwrap()["timestamp"], serde_json::json!({ "time": time::iso(authority.at), "authority": "Test Time Authority", "intact": true }));
  // The time authority's root unknown: said in a note.
  let check = document.check(&contents, CADES, None, &Roots(vec![root.cert.der.clone()]));
  assert_eq!((check.intact, check.trust), (true, Trust::Trusted));
  assert!(check.notes.iter().any(|note| note.contains("does not trust the certificate of the timestamp authority")), "{:?}", check.notes);
  // Without the stamp the same signature is from a certificate that has expired.
  let document = Document::new(8192);
  document.sign(&signer.key, &[signer.cert.clone(), root.cert.clone()]);
  assert_eq!(document.check(&document.contents(), CADES, None, &both).trust, Trust::Expired);

  // A stamp made for another signature does not vouch for this one.
  let document = Document::new(8192);
  let mut signature = document.prepared_signature(&signer, &root);
  signature.add_timestamp(&authority.token(&keys::sha256(b"another signature"), None));
  document.write(&signature.to_der());
  let check = document.check(&document.contents(), CADES, None, &both);
  assert!(check.intact);
  assert_eq!(check.timestamp.as_ref().map(|stamp| stamp.intact), Some(false));
  assert_eq!(check.trust, Trust::Expired, "the stamp's time must not be used");
  assert!(check.notes.iter().any(|note| note.contains("does not agree with the signature")), "{:?}", check.notes);
}

impl Document {
  /// A signature over the document, not yet written into it.
  fn prepared_signature(&self, signer: &Made, root: &Made) -> cms::Signature {
    cms::sign_reader(super::super::file::Covered::open(&self.path, &self.ranges()).unwrap(), &signer.key, &[signer.cert.clone(), root.cert.clone()]).unwrap()
  }
}

#[test]
fn a_bad_answer_from_the_time_authority_is_an_error_in_words() {
  let authority = Arc::new(Authority::new(time::now()));
  let value = b"a signature value";
  for (answer, words) in [
    (Answer::WrongImprint, "the timestamp is not for this signature"),
    (Answer::WrongNonce, "the timestamp does not agree with this request"),
    (Answer::Refuse, "the timestamp authority rejected the request (its message: not today)"),
    (Answer::Spoiled, "the signature of the timestamp is not correct"),
    (Answer::Nonsense, "the program cannot read the answer of the timestamp authority"),
  ] {
    let (address, served) = serve(authority.clone(), answer);
    assert_eq!(tsp::fetch(&address, value).err().as_deref(), Some(words));
    served.join().unwrap();
  }
  // Nobody listening: the port was just given back.
  let free = TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap();
  let error = tsp::fetch(&format!("http://{free}/"), value).err().unwrap();
  assert!(error.starts_with("the program cannot connect to the timestamp authority"), "{error}");
  // An address that is none.
  for address in ["", "ftp://127.0.0.1/", "timestamp.example"] {
    assert_eq!(tsp::fetch(address, value).err().as_deref(), Some("the address of the timestamp authority must start with http:// or https://"));
  }
  // The pieces by themselves: a request is 8 random bytes of number, and an answer to another request is refused.
  let (request, nonce) = tsp::request(value).unwrap();
  let (_, other) = tsp::request(value).unwrap();
  assert_ne!(nonce, other);
  let answer = authority.answer(&request, Answer::Good);
  assert!(tsp::accept(&answer, value, &nonce).is_ok());
  assert!(tsp::accept(&answer, value, &other).is_err());
  assert!(tsp::accept(&answer, b"another value", &nonce).is_err());
  for length in 0..answer.len() {
    assert!(tsp::accept(&answer[..length], value, &nonce).is_err(), "cut to {length}");
  }
}

/// A timestamp over a whole document (/SubFilter ETSI.RFC3161).
#[test]
fn a_document_timestamp_is_checked() {
  let authority = Authority::new(time::now() - DAY);
  let document = Document::new(8192);
  let digest = super::super::file::digest(&document.path, &document.ranges(), keys::Hash::Sha256).unwrap();
  document.write(&authority.token(&digest, None));
  let contents = document.contents();
  let check = document.check(&contents, "ETSI.RFC3161", None, &Roots(vec![authority.root.cert.der.clone()]));
  assert_eq!(check.error, None);
  assert_eq!((check.intact, check.trust), (true, Trust::Trusted), "{}", check.trust_detail);
  assert_eq!(check.timestamp.as_ref().map(|stamp| (stamp.time.clone(), stamp.intact)), Some((time::iso(authority.at), true)));
  assert_eq!(check.chain.len(), 2);
  document.flip(7);
  let check = document.check(&contents, "ETSI.RFC3161", None, &Roots(Vec::new()));
  assert!(!check.intact);
  assert_eq!(check.timestamp.map(|stamp| stamp.intact), Some(false));
  document.flip(7);
  // An ordinary signature is not a document timestamp.
  let signer = person("Ada Lovelace", NewKey::P256, None);
  let plain = Document::new(8192);
  plain.sign(&signer.key, std::slice::from_ref(&signer.cert));
  assert!(plain.check(&plain.contents(), "ETSI.RFC3161", None, &Roots(Vec::new())).error.is_some());
}
