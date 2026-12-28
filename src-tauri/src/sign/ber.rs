//! ASN.1 as signatures carry it. The reader takes BER as well as DER:
//! signatures in real documents come with lengths left open and with sets
//! out of order, and what was signed is the bytes as they stand, so the
//! reader hands back the bytes themselves and never re-sorts them. The
//! writer makes DER only.

pub type Res<T> = Result<T, String>;

/// How deep one thing may sit inside another before the input is refused.
const DEPTH: usize = 40;

fn damaged() -> String {
  "it is damaged or not complete".into()
}

/// One element: its first byte, all of its bytes, and those of its content.
#[derive(Clone, Copy, Debug)]
pub struct Node<'a> {
  pub tag: u8,
  pub raw: &'a [u8],
  pub body: &'a [u8],
}

pub const SEQUENCE: u8 = 0x30;
pub const SET: u8 = 0x31;
pub const INTEGER: u8 = 0x02;
pub const OCTETS: u8 = 0x04;
pub const OID: u8 = 0x06;

/// The first element of 'input' and what follows it.
pub fn read(input: &[u8]) -> Res<(Node<'_>, &[u8])> {
  read_at(input, 0)
}

fn read_at(input: &[u8], depth: usize) -> Res<(Node<'_>, &[u8])> {
  if depth > DEPTH {
    return Err(damaged());
  }
  let tag = *input.first().ok_or_else(damaged)?;
  // Tag numbers above 30 do not occur in what is read here.
  if tag & 0x1f == 0x1f {
    return Err(damaged());
  }
  let first = *input.get(1).ok_or_else(damaged)?;
  let (head, length) = match first {
    0..0x80 => (2, Some(first as usize)),
    0x80 => (2, None),
    _ => {
      let count = (first & 0x7f) as usize;
      if count > 4 {
        return Err(damaged());
      }
      let bytes = input.get(2..2 + count).ok_or_else(damaged)?;
      (2 + count, Some(bytes.iter().fold(0usize, |all, byte| (all << 8) | *byte as usize)))
    }
  };
  match length {
    Some(length) => {
      let end = head.checked_add(length).filter(|end| *end <= input.len()).ok_or_else(damaged)?;
      Ok((Node { tag, raw: &input[..end], body: &input[head..end] }, &input[end..]))
    }
    // The length is left open: the content runs up to two zero bytes.
    None => {
      if tag & 0x20 == 0 {
        return Err(damaged());
      }
      let mut rest = &input[head..];
      loop {
        if rest.len() >= 2 && rest[0] == 0 && rest[1] == 0 {
          let end = input.len() - rest.len();
          return Ok((Node { tag, raw: &input[..end + 2], body: &input[head..end] }, &rest[2..]));
        }
        rest = read_at(rest, depth + 1)?.1;
      }
    }
  }
}

impl<'a> Node<'a> {
  pub fn constructed(&self) -> bool {
    self.tag & 0x20 != 0
  }

  /// The elements inside this one.
  pub fn children(&self) -> Res<Vec<Node<'a>>> {
    if !self.constructed() {
      return Err(damaged());
    }
    let mut rest = self.body;
    let mut all = Vec::new();
    while !rest.is_empty() {
      let (node, after) = read(rest)?;
      all.push(node);
      rest = after;
    }
    Ok(all)
  }

  /// The elements inside, when this has the tag asked for.
  pub fn inside(&self, tag: u8) -> Res<Vec<Node<'a>>> {
    if self.tag != tag {
      return Err(damaged());
    }
    self.children()
  }

  /// An object identifier as dotted numbers.
  pub fn oid(&self) -> Res<String> {
    if self.tag != OID || self.body.is_empty() || self.body.len() > 40 {
      return Err(damaged());
    }
    let mut parts: Vec<u64> = Vec::new();
    let mut value: u64 = 0;
    for (i, byte) in self.body.iter().enumerate() {
      if value >> 56 != 0 {
        return Err(damaged());
      }
      value = (value << 7) | (*byte & 0x7f) as u64;
      if byte & 0x80 == 0 {
        if parts.is_empty() {
          let first = (value / 40).min(2);
          parts.push(first);
          parts.push(value - first * 40);
        } else {
          parts.push(value);
        }
        value = 0;
      } else if i + 1 == self.body.len() {
        return Err(damaged());
      }
    }
    Ok(parts.iter().map(|part| part.to_string()).collect::<Vec<_>>().join("."))
  }

  /// The bytes of an OCTET STRING.
  pub fn octet_string(&self) -> Res<Vec<u8>> {
    if self.tag & !0x20 != OCTETS {
      return Err(damaged());
    }
    self.octets()
  }

  /// The bytes of a string of bytes under whatever tag, joined when it comes in pieces.
  pub fn octets(&self) -> Res<Vec<u8>> {
    let mut all = Vec::new();
    self.gather(&mut all, 0)?;
    Ok(all)
  }

  fn gather(&self, into: &mut Vec<u8>, depth: usize) -> Res<()> {
    if depth > DEPTH {
      return Err(damaged());
    }
    if !self.constructed() {
      into.extend_from_slice(self.body);
      return Ok(());
    }
    for piece in self.children()? {
      piece.gather(into, depth + 1)?;
    }
    Ok(())
  }

  /// A whole number's bytes without the zeros in front.
  pub fn number(&self) -> Res<&'a [u8]> {
    if self.tag != INTEGER || self.body.is_empty() {
      return Err(damaged());
    }
    let zeros = self.body.iter().take_while(|byte| **byte == 0).count();
    Ok(&self.body[zeros.min(self.body.len() - 1)..])
  }

  /// A small whole number that is not negative.
  pub fn small(&self) -> Res<u64> {
    let bytes = self.number()?;
    if bytes.len() > 8 || self.body[0] & 0x80 != 0 {
      return Err(damaged());
    }
    Ok(bytes.iter().fold(0u64, |all, byte| (all << 8) | *byte as u64))
  }

  /// The bytes of a string of bits that fills whole bytes.
  pub fn bits(&self) -> Res<&'a [u8]> {
    if self.tag != 0x03 || self.body.is_empty() {
      return Err(damaged());
    }
    Ok(&self.body[1..])
  }

  /// The same element with every length written out, as DER has it.
  /// Nothing is put in another order.
  pub fn to_der(&self) -> Vec<u8> {
    self.closed(0).unwrap_or_else(|| self.raw.to_vec())
  }

  fn closed(&self, depth: usize) -> Option<Vec<u8>> {
    if depth > DEPTH {
      return None;
    }
    if !self.constructed() {
      return Some(tlv(self.tag, self.body));
    }
    let mut body = Vec::with_capacity(self.body.len());
    for child in self.children().ok()? {
      body.extend(child.closed(depth + 1)?);
    }
    Some(tlv(self.tag, &body))
  }
}

// ---- Writing ---------------------------------------------------------------

pub fn tlv(tag: u8, body: &[u8]) -> Vec<u8> {
  let mut out = Vec::with_capacity(body.len() + 6);
  out.push(tag);
  if body.len() < 0x80 {
    out.push(body.len() as u8);
  } else {
    let bytes = (body.len() as u64).to_be_bytes();
    let skip = bytes.iter().take_while(|byte| **byte == 0).count();
    out.push(0x80 | (8 - skip) as u8);
    out.extend_from_slice(&bytes[skip..]);
  }
  out.extend_from_slice(body);
  out
}

pub fn sequence(parts: &[&[u8]]) -> Vec<u8> {
  tlv(SEQUENCE, &parts.concat())
}

/// A set of things of one kind, which DER keeps in the order of their bytes.
pub fn set_of(tag: u8, mut items: Vec<Vec<u8>>) -> Vec<u8> {
  items.sort();
  items.dedup();
  tlv(tag, &items.concat())
}

pub fn oid(dotted: &str) -> Vec<u8> {
  let parts: Vec<u64> = dotted.split('.').map(|part| part.parse().unwrap_or(0)).collect();
  let mut body = Vec::new();
  let mut push = |mut value: u64| {
    let mut bytes = vec![(value & 0x7f) as u8];
    value >>= 7;
    while value > 0 {
      bytes.push(0x80 | (value & 0x7f) as u8);
      value >>= 7;
    }
    bytes.reverse();
    body.extend(bytes);
  };
  if parts.len() >= 2 {
    push(parts[0] * 40 + parts[1]);
    parts[2..].iter().for_each(|part| push(*part));
  }
  tlv(OID, &body)
}

/// A whole number that is not negative, from its bytes.
pub fn number(bytes: &[u8]) -> Vec<u8> {
  let zeros = bytes.iter().take_while(|byte| **byte == 0).count();
  let bytes = &bytes[zeros..];
  let mut body = Vec::with_capacity(bytes.len() + 1);
  if bytes.first().is_none_or(|byte| byte & 0x80 != 0) {
    body.push(0);
  }
  body.extend_from_slice(bytes);
  tlv(INTEGER, &body)
}

pub fn small(value: u64) -> Vec<u8> {
  number(&value.to_be_bytes())
}

pub fn octets(bytes: &[u8]) -> Vec<u8> {
  tlv(OCTETS, bytes)
}

pub fn bits(bytes: &[u8]) -> Vec<u8> {
  let mut body = Vec::with_capacity(bytes.len() + 1);
  body.push(0);
  body.extend_from_slice(bytes);
  tlv(0x03, &body)
}

pub const NULL: [u8; 2] = [0x05, 0x00];

/// An algorithm by its identifier, with the empty parameter some algorithms are written with.
pub fn algorithm(dotted: &str, null: bool) -> Vec<u8> {
  let id = oid(dotted);
  if null { sequence(&[&id, &NULL]) } else { sequence(&[&id]) }
}

/// Wrapped in a numbered tag of its own.
pub fn tagged(number: u8, body: &[u8]) -> Vec<u8> {
  tlv(0xa0 | number, body)
}
