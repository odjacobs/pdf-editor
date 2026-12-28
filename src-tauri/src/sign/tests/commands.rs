//! The commands the page calls, short of Tauri itself: the same functions, given the app's state directly.

use std::fs;
use std::sync::Arc;

use zeroize::Zeroizing;

use super::super::commands::{self, Bytes, Gap, Identities, Signed};
use super::super::{NewIdentity, Trust, time};
use super::timestamp::{Answer, Authority, serve};
use super::{Roots, prepared};
use crate::files::Files;
use crate::platform::SystemTrust;

fn number(picked: crate::files::Picked) -> u32 {
  serde_json::to_value(picked).unwrap()["id"].as_u64().unwrap() as u32
}

fn password(text: &str) -> Zeroizing<String> {
  Zeroizing::new(text.to_string())
}

/// The arguments as the page sends them, and the answer as it gets it.
#[test]
fn arguments_and_answers_have_the_agreed_shape() {
  let gap: Gap = serde_json::from_value(serde_json::json!({ "offset": 120, "length": 16384 })).unwrap();
  assert_eq!(serde_json::to_string(&(gap.offset(), gap.length())).unwrap(), "[120,16384]");
  let hex: Bytes = serde_json::from_value(serde_json::json!("30 0A ff\n00")).unwrap();
  assert_eq!(hex.bytes().unwrap(), [0x30, 0x0a, 0xff, 0x00]);
  let list: Bytes = serde_json::from_value(serde_json::json!([48, 10, 255])).unwrap();
  assert_eq!(list.bytes().unwrap(), [0x30, 0x0a, 0xff]);
  for bad in ["3", "zz", "30 0"] {
    assert!(serde_json::from_value::<Bytes>(serde_json::json!(bad)).unwrap().bytes().is_err(), "{bad}");
  }
  let signed = serde_json::to_value(Signed { timestamp: None, warnings: vec!["a".into()] }).unwrap();
  assert_eq!(signed, serde_json::json!({ "timestamp": null, "warnings": ["a"] }));
}

#[test]
fn an_identity_is_made_opened_and_signed_with() {
  let folder = tempfile::tempdir().unwrap();
  let (files, identities) = (Files::default(), Identities::default());
  let in_store = commands::list(&identities).len();

  // Made, and written where the user chose.
  let new: NewIdentity = serde_json::from_value(serde_json::json!({ "name": "Ada Lovelace", "email": "ada@example.org", "years": 3, "key": "p-256" })).unwrap();
  let pfx = number(files.add(folder.path().join("ada.pfx")));
  assert!(commands::create_identity(&files, &identities, &new, password(""), pfx).unwrap_err().contains("password"));
  assert!(!folder.path().join("ada.pfx").exists());
  let made = commands::create_identity(&files, &identities, &new, password("correct horse"), pfx).unwrap();
  assert_eq!((made.id.as_str(), made.name.as_str(), made.source, made.self_signed), ("file-1", "Ada Lovelace", "file", true));
  assert!(fs::metadata(folder.path().join("ada.pfx")).unwrap().len() > 500);
  let listed = commands::list(&identities);
  assert_eq!(listed.len(), in_store + 1);
  assert_eq!(listed.last().unwrap().id, "file-1");
  assert!(listed[..in_store].iter().all(|identity| identity.source == "store" && identity.id.starts_with("store-")));
  // Forgotten, and opened again from the file.
  commands::forget(&identities, "file-1");
  assert_eq!(commands::list(&identities).len(), in_store);
  assert_eq!(commands::open_identity(&files, &identities, pfx, password("wrong")).unwrap_err(), "The password is not correct for this file");
  let opened = commands::open_identity(&files, &identities, pfx, password("correct horse")).unwrap();
  assert_eq!((opened.id.as_str(), &opened.serial, &opened.email), ("file-2", &made.serial, &Some("ada@example.org".to_string())));

  // A document prepared for signing, signed where it lies.
  let prepared = prepared(8192);
  let path = folder.path().join("document.pdf");
  fs::write(&path, &prepared.bytes).unwrap();
  let document = number(files.add(path.clone()));
  let gap = || serde_json::from_value::<Gap>(serde_json::json!({ "offset": prepared.offset, "length": prepared.length })).unwrap();
  let unchanged = || fs::read(&path).unwrap() == prepared.bytes;
  // What cannot work is refused before anything is written.
  assert!(commands::sign(&files, &identities, document, prepared.byte_range, &gap(), "file-1", None).unwrap_err().contains("not open now"));
  assert!(commands::sign(&files, &identities, document + 100, prepared.byte_range, &gap(), "file-2", None).is_err());
  let [a, b, c, d] = prepared.byte_range;
  assert!(commands::sign(&files, &identities, document, [a, b + 5, c, d], &gap(), "file-2", None).unwrap_err().contains("include the space for the signature"));
  assert!(commands::sign(&files, &identities, document, [a, b, c - 5, d + 5], &gap(), "file-2", None).unwrap_err().contains("include the space for the signature"));
  assert!(commands::sign(&files, &identities, document, [a, b, c, d + 1], &gap(), "file-2", None).unwrap_err().contains("do not agree with the document"));
  let shifted: Gap = serde_json::from_value(serde_json::json!({ "offset": prepared.offset + 2, "length": prepared.length - 2 })).unwrap();
  assert!(commands::sign(&files, &identities, document, prepared.byte_range, &shifted, "file-2", None).unwrap_err().contains("is not empty or is not at the given position"));
  // A time authority that cannot be reached: an error, and the document is as it was.
  let free = std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap();
  let error = commands::sign(&files, &identities, document, prepared.byte_range, &gap(), "file-2", Some(&format!("http://{free}/"))).unwrap_err();
  assert!(error.starts_with("No timestamp could be had: the program cannot connect to the timestamp authority") && error.contains("Nothing was written"), "{error}");
  assert!(unchanged());

  let signed = commands::sign(&files, &identities, document, prepared.byte_range, &gap(), "file-2", None).unwrap();
  assert_eq!((signed.timestamp, signed.warnings), (None, Vec::<String>::new()));
  let after = fs::read(&path).unwrap();
  assert_eq!(after.len(), prepared.bytes.len());
  let digits = String::from_utf8(after[prepared.offset as usize..(prepared.offset + prepared.length) as usize].to_vec()).unwrap();
  assert!(digits.starts_with("3082") && digits.ends_with("0000"));
  // Signing over a signature is refused.
  assert!(commands::sign(&files, &identities, document, prepared.byte_range, &gap(), "file-2", None).is_err());
  assert_eq!(fs::read(&path).unwrap(), after);

  // Checked as the page asks for it: the digits as they are, against this computer's own trusted authorities.
  let check = commands::check(&files, document, Some(prepared.byte_range), Bytes::Hex(digits.clone()), "ETSI.CAdES.detached", None, &SystemTrust).unwrap();
  assert_eq!(check.error, None);
  assert!(check.intact);
  assert_ne!(check.trust, Trust::Trusted, "a certificate made a moment ago is trusted by nobody");
  assert!(check.trust_detail.contains("did not examine revocation"), "{}", check.trust_detail);
  println!("{:?}: {}", check.trust, check.trust_detail);
  assert_eq!(check.chain[0].serial, made.serial);
  // The document's own date for the signature is taken when the signature carries none.
  let check = commands::check(&files, document, Some(prepared.byte_range), Bytes::Hex(digits.clone()), "ETSI.CAdES.detached", Some("2001-01-01T00:00:00+01:00"), &Roots(Vec::new())).unwrap();
  assert_eq!((check.intact, check.trust), (true, Trust::Expired));
  // What cannot be checked is an error in the answer, not a failure of the call.
  for check in [
    commands::check(&files, document, None, Bytes::Hex(digits.clone()), "ETSI.CAdES.detached", None, &SystemTrust),
    commands::check(&files, document, Some([a, b, c, d + 1]), Bytes::Hex(digits.clone()), "ETSI.CAdES.detached", None, &SystemTrust),
    commands::check(&files, document, Some(prepared.byte_range), Bytes::Hex("not digits".into()), "ETSI.CAdES.detached", None, &SystemTrust),
    commands::check(&files, document, Some(prepared.byte_range), Bytes::List(vec![1, 2, 3]), "ETSI.CAdES.detached", None, &SystemTrust),
  ] {
    let check = check.unwrap();
    assert!(!check.intact && check.error.is_some_and(|error| error.starts_with("The program cannot read the signature: ")));
  }
  assert!(commands::check(&files, document + 100, Some(prepared.byte_range), Bytes::Hex(digits), "ETSI.CAdES.detached", None, &SystemTrust).is_err());
}

#[test]
fn a_document_is_signed_with_a_timestamp() {
  let folder = tempfile::tempdir().unwrap();
  let (files, identities) = (Files::default(), Identities::default());
  let new: NewIdentity = serde_json::from_value(serde_json::json!({ "name": "Ada Lovelace", "years": 1, "key": "rsa-2048" })).unwrap();
  let made = commands::create_identity(&files, &identities, &new, password("pw"), number(files.add(folder.path().join("ada.pfx")))).unwrap();
  // Room left for less than the whole file: signed, with a warning.
  let prepared = prepared(8192);
  let path = folder.path().join("document.pdf");
  fs::write(&path, [&prepared.bytes[..], b"% added after\n"].concat()).unwrap();
  let document = number(files.add(path.clone()));
  let gap: Gap = serde_json::from_value(serde_json::json!({ "offset": prepared.offset, "length": prepared.length })).unwrap();

  let authority = Arc::new(Authority::new(time::now() - 30));
  let (address, served) = serve(authority.clone(), Answer::Good);
  let signed = commands::sign(&files, &identities, document, prepared.byte_range, &gap, &made.id, Some(&address)).unwrap();
  served.join().unwrap();
  assert_eq!(signed.timestamp, Some(time::iso(authority.at)));
  assert_eq!(signed.warnings.len(), 1);
  assert!(signed.warnings[0].contains("does not cover all of the document"));

  let after = fs::read(&path).unwrap();
  let digits: Vec<u8> = after[prepared.offset as usize..(prepared.offset + prepared.length) as usize].to_vec();
  let store = Roots(vec![authority.root.cert.der.clone()]);
  let check = commands::check(&files, document, Some(prepared.byte_range), Bytes::Hex(String::from_utf8(digits).unwrap()), "ETSI.CAdES.detached", None, &store).unwrap();
  assert_eq!((check.intact, check.error.clone()), (true, None));
  assert_eq!(check.timestamp.map(|stamp| (stamp.time, stamp.intact)), Some((time::iso(authority.at), true)));
  assert!(check.notes.is_empty(), "{:?}", check.notes);
}
