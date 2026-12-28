//! Cross-checks against OpenSSL, when it is installed (Git for Windows
//! brings one). Without it these tests say so and pass.

use std::fs;
use std::path::Path;
use std::process::Command;

use super::super::keys::{self, Hash};
use super::super::{NewKey, Trust, ber, cms, pfx, time, tsp, verify};
use super::{Roots, authority, person};

fn openssl() -> Option<String> {
  let version = Command::new("openssl").arg("version").output().ok().filter(|out| out.status.success())?;
  Some(String::from_utf8_lossy(&version.stdout).trim().to_string())
}

/// Run OpenSSL in 'folder'; its answer when it succeeded, else what it complained of.
fn run(folder: &Path, arguments: &[&str]) -> Result<String, String> {
  let out = Command::new("openssl").args(arguments).current_dir(folder).output().unwrap();
  let said = format!("{}{}", String::from_utf8_lossy(&out.stdout), String::from_utf8_lossy(&out.stderr));
  if out.status.success() { Ok(said) } else { Err(format!("openssl {}: {said}", arguments.join(" "))) }
}

fn base64(bytes: &[u8]) -> String {
  const LETTERS: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  let mut text = String::new();
  for three in bytes.chunks(3) {
    let word = (three[0] as u32) << 16 | (*three.get(1).unwrap_or(&0) as u32) << 8 | *three.get(2).unwrap_or(&0) as u32;
    for i in 0..4 {
      text.push(if i <= three.len() { LETTERS[(word >> (18 - 6 * i) & 63) as usize] as char } else { '=' });
    }
  }
  text
}

fn pem(label: &str, der: &[u8]) -> String {
  let body: Vec<String> = base64(der).as_bytes().chunks(64).map(|line| String::from_utf8_lossy(line).into_owned()).collect();
  format!("-----BEGIN {label}-----\n{}\n-----END {label}-----\n", body.join("\n"))
}

fn from_pem(text: &str) -> Vec<u8> {
  let letters: Vec<u8> = text.lines().filter(|line| !line.starts_with("-----")).flat_map(|line| line.trim().bytes()).filter(|c| *c != b'=').collect();
  let value = |c: u8| b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/".iter().position(|letter| *letter == c).unwrap() as u32;
  let mut bytes = Vec::new();
  for four in letters.chunks(4) {
    let word = four.iter().fold(0u32, |word, c| word << 6 | value(*c)) << (6 * (4 - four.len()));
    bytes.extend_from_slice(&word.to_be_bytes()[1..four.len()]);
  }
  bytes
}

/// What we sign, OpenSSL accepts.
#[test]
fn openssl_verifies_our_signatures() {
  let Some(version) = openssl() else { return println!("openssl is not installed: skipped") };
  let folder = tempfile::tempdir().unwrap();
  let data = b"The bytes a signature covers.\n".repeat(100);
  fs::write(folder.path().join("data"), &data).unwrap();
  let root = authority("Test Root", None);
  fs::write(folder.path().join("root.pem"), pem("CERTIFICATE", &root.cert.der)).unwrap();
  for kind in [NewKey::Rsa2048, NewKey::P256] {
    let signer = person("Ada Lovelace", kind, Some(&root));
    let signature = cms::sign(&keys::sha256(&data), &signer.key, &[signer.cert.clone(), root.cert.clone()]).unwrap().to_der();
    fs::write(folder.path().join("signature.der"), &signature).unwrap();
    let verify = ["cms", "-verify", "-binary", "-inform", "DER", "-in", "signature.der", "-content", "data", "-CAfile", "root.pem", "-out", "verified"];
    let said = run(folder.path(), &verify).unwrap();
    assert!(said.contains("Verification successful") || said.contains("CMS Verification successful"), "{said}");
    assert_eq!(fs::read(folder.path().join("verified")).unwrap(), data);
    // As a CAdES signature too, which makes OpenSSL check the signing-certificate attribute.
    run(folder.path(), &[&verify[..], &["-cades"]].concat()).unwrap();
    // OpenSSL notices a change to the content, and an authority it was not told to trust.
    fs::write(folder.path().join("changed"), [&data[..], b"x"].concat()).unwrap();
    assert!(run(folder.path(), &["cms", "-verify", "-binary", "-inform", "DER", "-in", "signature.der", "-content", "changed", "-CAfile", "root.pem", "-out", "verified"]).is_err());
    let other = authority("Another Root", None);
    fs::write(folder.path().join("other.pem"), pem("CERTIFICATE", &other.cert.der)).unwrap();
    assert!(run(folder.path(), &["cms", "-verify", "-binary", "-inform", "DER", "-in", "signature.der", "-content", "data", "-CAfile", "other.pem", "-out", "verified"]).is_err());
    println!("{version} verifies our {kind:?} signature");
  }
  // The certificates we make read as intended.
  let text = run(folder.path(), &["x509", "-in", "root.pem", "-noout", "-text"]).unwrap();
  assert!(text.contains("CA:TRUE") && text.contains("Certificate Sign"), "{text}");
}

/// What OpenSSL signs, we accept: the kinds of key, digest and padding that documents are signed with.
#[test]
fn we_verify_openssl_signatures() {
  let Some(version) = openssl() else { return println!("openssl is not installed: skipped") };
  let folder = tempfile::tempdir().unwrap();
  let data = b"The bytes a signature covers.\r\n".repeat(100);
  fs::write(folder.path().join("data"), &data).unwrap();
  let covered = |hash: Hash| Ok(hash.digest(&data));
  let keys: [(&str, &[&str]); 4] = [
    ("rsa", &["-newkey", "rsa:2048"]),
    ("rsa3072", &["-newkey", "rsa:3072"]),
    ("p256", &["-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256"]),
    ("p384", &["-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-384"]),
  ];
  for (name, key) in keys {
    let (key_file, cert_file) = (format!("{name}.key"), format!("{name}.pem"));
    run(folder.path(), &[&["req", "-x509", "-nodes", "-keyout", &key_file, "-out", &cert_file, "-subj", "/CN=OpenSSL Signer/O=Elsewhere", "-days", "2"], key].concat()).unwrap();
    let own = from_pem(&fs::read_to_string(folder.path().join(&cert_file)).unwrap());
    let cases: &[(&[&str], &str)] = match name {
      "rsa" => &[
        (&["-md", "sha256"], "SHA-256 with RSA (2048 bits)"),
        (&["-md", "sha384"], "SHA-384 with RSA (2048 bits)"),
        (&["-md", "sha512"], "SHA-512 with RSA (2048 bits)"),
        (&["-md", "sha1"], "SHA-1 with RSA (2048 bits)"),
        (&["-md", "sha256", "-keyopt", "rsa_padding_mode:pss"], "SHA-256 with RSA-PSS (2048 bits)"),
        (&["-md", "sha512", "-keyopt", "rsa_padding_mode:pss", "-keyopt", "rsa_pss_saltlen:20"], "SHA-512 with RSA-PSS (2048 bits)"),
        (&["-md", "sha256", "-cades"], "SHA-256 with RSA (2048 bits)"),
        (&["-md", "sha256", "-noattr"], "SHA-256 with RSA (2048 bits)"),
        (&["-md", "sha256", "-keyid"], "SHA-256 with RSA (2048 bits)"),
      ],
      "rsa3072" => &[(&["-md", "sha256"], "SHA-256 with RSA (3072 bits)")],
      "p256" => &[(&["-md", "sha256"], "SHA-256 with ECDSA (P-256)"), (&["-md", "sha384"], "SHA-384 with ECDSA (P-256)"), (&["-md", "sha1"], "SHA-1 with ECDSA (P-256)"), (&["-md", "sha256", "-noattr"], "SHA-256 with ECDSA (P-256)")],
      _ => &[(&["-md", "sha256"], "SHA-256 with ECDSA (P-384)"), (&["-md", "sha384", "-cades"], "SHA-384 with ECDSA (P-384)"), (&["-md", "sha512"], "SHA-512 with ECDSA (P-384)")],
    };
    for (options, words) in cases {
      run(folder.path(), &[&["cms", "-sign", "-binary", "-outform", "DER", "-signer", &cert_file, "-inkey", &key_file, "-in", "data", "-out", "signature.der"], *options].concat()).unwrap();
      let signature = fs::read(folder.path().join("signature.der")).unwrap();
      let what = format!("{name} {}", options.join(" "));
      let check = verify::verify(&covered, &signature, "adbe.pkcs7.detached", None, &Roots(vec![own.clone()]), time::now());
      assert_eq!(check.error, None, "{what}");
      assert!(check.intact, "{what}: {:?}", check.notes);
      assert_eq!(check.algorithm, *words, "{what}");
      assert_eq!(check.trust, Trust::Trusted, "{what}");
      assert_eq!(check.chain[0].subject, "O=Elsewhere, CN=OpenSSL Signer", "{what}");
      // OpenSSL writes the time of signing into what it signs, unless told to sign nothing but the content.
      assert_eq!(check.claimed_time.is_some(), !options.contains(&"-noattr"), "{what}");
      assert_eq!(check.notes.iter().any(|note| note.contains("SHA-1")), options.contains(&"sha1"), "{what}: {:?}", check.notes);
      // The same signature over other bytes does not hold.
      let other = verify::verify(&|hash: Hash| Ok(hash.digest(b"other bytes")), &signature, "adbe.pkcs7.detached", None, &Roots(Vec::new()), time::now());
      assert!(!other.intact && other.error.is_none(), "{what}");
    }
    println!("we verify {} signatures made by {version} with its {name} key", cases.len());
  }
}

/// Certificate files travel both ways, with today's protection and the older ones.
#[test]
fn pfx_files_are_exchanged_with_openssl() {
  let Some(version) = openssl() else { return println!("openssl is not installed: skipped") };
  let folder = tempfile::tempdir().unwrap();
  // Ours, read by OpenSSL.
  let root = authority("Test Root", None);
  for kind in [NewKey::Rsa2048, NewKey::P256] {
    let signer = person("Ada Lovelace", kind, Some(&root));
    let opened = pfx::Opened { key: signer.key, chain: vec![signer.cert.clone(), root.cert.clone()] };
    fs::write(folder.path().join("ours.pfx"), pfx::write(&opened, "correct horse").unwrap()).unwrap();
    let said = run(folder.path(), &["pkcs12", "-in", "ours.pfx", "-passin", "pass:correct horse", "-nodes", "-info"]).unwrap();
    assert!(said.contains("Ada Lovelace") && said.contains("Test Root") && said.contains("PRIVATE KEY"), "{said}");
    assert!(said.contains("AES-256-CBC") && said.contains("sha256"), "{said}");
    assert!(run(folder.path(), &["pkcs12", "-in", "ours.pfx", "-passin", "pass:wrong", "-nodes"]).is_err());
  }
  // OpenSSL's, read by us.
  run(folder.path(), &["req", "-x509", "-nodes", "-newkey", "rsa:2048", "-keyout", "ca.key", "-out", "ca.pem", "-subj", "/CN=OpenSSL Root", "-days", "2"]).unwrap();
  run(folder.path(), &["req", "-new", "-nodes", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-keyout", "leaf.key", "-out", "leaf.csr", "-subj", "/CN=OpenSSL Signer"]).unwrap();
  run(folder.path(), &["x509", "-req", "-in", "leaf.csr", "-CA", "ca.pem", "-CAkey", "ca.key", "-CAcreateserial", "-out", "leaf.pem", "-days", "2"]).unwrap();
  let export = ["pkcs12", "-export", "-inkey", "leaf.key", "-in", "leaf.pem", "-certfile", "ca.pem", "-out", "theirs.pfx", "-passout", "pass:correct horse"];
  let kinds: [(&str, &[&str]); 4] = [
    ("as OpenSSL writes them today (AES-256, PBKDF2, SHA-256)", &[]),
    ("with triple DES and a SHA-1 check, as older programs write them", &["-certpbe", "PBE-SHA1-3DES", "-keypbe", "PBE-SHA1-3DES", "-macalg", "sha1"]),
    ("with AES-128 and many rounds", &["-certpbe", "AES-128-CBC", "-keypbe", "AES-128-CBC", "-iter", "20000"]),
    ("with 40-bit RC2 for the certificates, as old Windows wrote them", &["-legacy"]),
  ];
  for (what, options) in kinds {
    if let Err(why) = run(folder.path(), &[&export[..], options].concat()) {
      // The oldest ciphers are a separate part of OpenSSL that is not always installed.
      assert!(options.contains(&"-legacy"), "{why}");
      println!("not tried, as this OpenSSL cannot write them: files {what}");
      continue;
    }
    let file = fs::read(folder.path().join("theirs.pfx")).unwrap();
    let opened = pfx::read(&file, "correct horse").unwrap_or_else(|why| panic!("files {what}: {why}"));
    assert_eq!(opened.chain.iter().map(|cert| cert.name()).collect::<Vec<_>>(), ["OpenSSL Signer", "OpenSSL Root"], "{what}");
    assert_eq!(pfx::read(&file, "wrong").err().as_deref(), Some("The password is not correct for this file"), "{what}");
    let signature = cms::sign(&keys::sha256(b"document"), &opened.key, &opened.chain).unwrap().to_der();
    assert!(verify::check_cms(&signature, Some(&|hash: Hash| Ok(hash.digest(b"document")))).unwrap().intact(), "{what}");
    println!("we read files from {version} {what}");
  }
  // A file with an RSA key too.
  run(folder.path(), &["pkcs12", "-export", "-inkey", "ca.key", "-in", "ca.pem", "-out", "rsa.pfx", "-passout", "pass:pw"]).unwrap();
  assert_eq!(pfx::read(&fs::read(folder.path().join("rsa.pfx")).unwrap(), "pw").unwrap().chain[0].name(), "OpenSSL Root");
  // A key of a kind that cannot be signed with here is said to be so.
  run(folder.path(), &["req", "-x509", "-nodes", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-384", "-keyout", "p384.key", "-out", "p384.pem", "-subj", "/CN=P-384", "-days", "2"]).unwrap();
  run(folder.path(), &["pkcs12", "-export", "-inkey", "p384.key", "-in", "p384.pem", "-out", "p384.pfx", "-passout", "pass:pw"]).unwrap();
  let error = pfx::read(&fs::read(folder.path().join("p384.pfx")).unwrap(), "pw").err().unwrap();
  assert!(error.contains("you can use RSA and P-256 keys"), "{error}");
}

/// OpenSSL as the time authority: it reads our request, and we accept its answer.
#[test]
fn timestamps_are_exchanged_with_openssl() {
  let Some(version) = openssl() else { return println!("openssl is not installed: skipped") };
  let folder = tempfile::tempdir().unwrap();
  let signer = person("Ada Lovelace", NewKey::P256, None);
  let data = b"document";
  let mut signature = cms::sign(&keys::sha256(data), &signer.key, std::slice::from_ref(&signer.cert)).unwrap();
  let (request, nonce) = tsp::request(signature.value()).unwrap();
  fs::write(folder.path().join("request.tsq"), &request).unwrap();
  let said = run(folder.path(), &["ts", "-query", "-in", "request.tsq", "-text"]).unwrap();
  assert!(said.contains("Hash Algorithm: sha256") && said.contains("Certificate required: yes") && said.contains("Nonce: 0x"), "{said}");

  let made = run(
    folder.path(),
    &["req", "-x509", "-nodes", "-newkey", "rsa:2048", "-keyout", "tsa.key", "-out", "tsa.pem", "-subj", "/CN=OpenSSL Time Authority", "-days", "2", "-addext", "extendedKeyUsage=critical,timeStamping", "-addext", "keyUsage=critical,digitalSignature"],
  );
  made.unwrap();
  fs::write(folder.path().join("serial"), "01\n").unwrap();
  let settings = "[tsa]\ndefault_tsa = one\n[one]\ndir = .\nserial = $dir/serial\ncrypto_device = builtin\nsigner_cert = $dir/tsa.pem\nsigner_key = $dir/tsa.key\nsigner_digest = sha256\ndefault_policy = 1.2.3.4.1\ndigests = sha256, sha384, sha512\naccuracy = secs:1\nordering = no\ntsa_name = no\ness_cert_id_chain = no\ness_cert_id_alg = sha256\n";
  fs::write(folder.path().join("tsa.cnf"), settings).unwrap();
  run(folder.path(), &["ts", "-reply", "-config", "tsa.cnf", "-queryfile", "request.tsq", "-out", "answer.tsr"]).unwrap();
  let answer = fs::read(folder.path().join("answer.tsr")).unwrap();
  let before = time::now();
  let token = tsp::accept(&answer, signature.value(), &nonce).unwrap();
  assert!((token.time - before).abs() < 120, "the stamp's time {} is not now", time::iso(token.time));
  assert!(tsp::accept(&answer, b"another value", &nonce).is_err());

  // Carried in the signature, it is found and found whole.
  signature.add_timestamp(&token.der);
  let authority = from_pem(&fs::read_to_string(folder.path().join("tsa.pem")).unwrap());
  let check = verify::verify(&|hash: Hash| Ok(hash.digest(data)), &signature.to_der(), "ETSI.CAdES.detached", None, &Roots(vec![signer.cert.der.clone(), authority]), time::now());
  assert_eq!(check.error, None);
  assert!(check.intact);
  let stamp = check.timestamp.unwrap();
  assert_eq!((stamp.authority.as_str(), stamp.intact, stamp.time), ("OpenSSL Time Authority", true, time::iso(token.time)));
  assert!(check.notes.is_empty(), "{:?}", check.notes);
  // And OpenSSL agrees that the token inside our signature is a good answer to the request.
  let unsigned = ber::read(&signature.to_der()).unwrap().0.raw.to_vec();
  assert!(unsigned.windows(token.der.len()).any(|window| window == token.der));
  fs::write(folder.path().join("token.der"), &token.der).unwrap();
  let said = run(folder.path(), &["ts", "-verify", "-queryfile", "request.tsq", "-in", "token.der", "-token_in", "-CAfile", "tsa.pem"]).unwrap();
  assert!(said.contains("Verification: OK"), "{said}");
  println!("timestamps exchanged with {version}");
}
