//! Times: seconds since 1970 inside, ISO 8601 text for the page, and the
//! two ways ASN.1 writes a time.

use super::ber;

pub fn now() -> i64 {
  std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs() as i64).unwrap_or(0)
}

/// Year, month, day, hour, minute, second.
fn civil(unix: i64) -> (i64, i64, i64, i64, i64, i64) {
  let days = unix.div_euclid(86400);
  let second = unix.rem_euclid(86400);
  // Days to a date, after Howard Hinnant's well-known method.
  let z = days + 719468;
  let era = z.div_euclid(146097);
  let doe = z.rem_euclid(146097);
  let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
  let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
  let mp = (5 * doy + 2) / 153;
  let day = doy - (153 * mp + 2) / 5 + 1;
  let month = if mp < 10 { mp + 3 } else { mp - 9 };
  let year = yoe + era * 400 + if month <= 2 { 1 } else { 0 };
  (year, month, day, second / 3600, second % 3600 / 60, second % 60)
}

fn unix(year: i64, month: i64, day: i64, hour: i64, minute: i64, second: i64) -> Option<i64> {
  if !(1..=12).contains(&month) || !(1..=31).contains(&day) || hour > 23 || minute > 59 || second > 60 || !(0..=9999).contains(&year) {
    return None;
  }
  let y = if month <= 2 { year - 1 } else { year };
  let era = y.div_euclid(400);
  let yoe = y.rem_euclid(400);
  let doy = (153 * (if month > 2 { month - 3 } else { month + 9 }) + 2) / 5 + day - 1;
  let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
  Some((era * 146097 + doe - 719468) * 86400 + hour * 3600 + minute * 60 + second)
}

/// As the page shows times: 2026-03-09T14:05:00Z.
pub fn iso(at: i64) -> String {
  let (year, month, day, hour, minute, second) = civil(at);
  format!("{year:04}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}Z")
}

/// The day alone, for sentences.
pub fn day(at: i64) -> String {
  let (year, month, day, ..) = civil(at);
  format!("{year:04}-{month:02}-{day:02}")
}

fn digits(text: &[u8], from: usize, count: usize) -> Option<i64> {
  let part = text.get(from..from + count)?;
  part.iter().all(u8::is_ascii_digit).then(|| part.iter().fold(0i64, |all, digit| all * 10 + (*digit - b'0') as i64))
}

/// What follows the seconds: nothing or Z, or hours and minutes ahead of or behind UTC, as seconds to take off.
fn zone(text: &[u8]) -> Option<i64> {
  match text.first() {
    None | Some(b'Z') | Some(b'z') => Some(0),
    Some(sign @ (b'+' | b'-')) => {
      let rest: Vec<u8> = text[1..].iter().copied().filter(|c| *c != b':' && *c != b'\'').collect();
      let offset = digits(&rest, 0, 2)? * 3600 + digits(&rest, 2, 2).unwrap_or(0) * 60;
      Some(if *sign == b'+' { offset } else { -offset })
    }
    _ => None,
  }
}

/// A time from a certificate or a signature: UTCTime (two-digit year) or GeneralizedTime.
pub fn from_asn1(node: &ber::Node) -> Option<i64> {
  let text = node.body;
  let (year, at) = match node.tag {
    0x17 => {
      let year = digits(text, 0, 2)?;
      (if year < 50 { 2000 + year } else { 1900 + year }, 2)
    }
    0x18 => (digits(text, 0, 4)?, 4),
    _ => return None,
  };
  let (month, day, hour, minute) = (digits(text, at, 2)?, digits(text, at + 2, 2)?, digits(text, at + 4, 2)?, digits(text, at + 6, 2)?);
  let mut at = at + 8;
  let second = match digits(text, at, 2) {
    Some(second) => {
      at += 2;
      second
    }
    None => 0,
  };
  // Parts of a second are left out.
  if matches!(text.get(at), Some(b'.' | b',')) {
    at += 1 + text[at + 1..].iter().take_while(|c| c.is_ascii_digit()).count();
  }
  Some(unix(year, month, day, hour, minute, second)? - zone(text.get(at..)?)?)
}

/// A time as certificates write it: two-digit years up to 2049, four after.
pub fn to_asn1(at: i64) -> Vec<u8> {
  let (year, month, day, hour, minute, second) = civil(at);
  if (1950..2050).contains(&year) {
    ber::tlv(0x17, format!("{:02}{month:02}{day:02}{hour:02}{minute:02}{second:02}Z", year % 100).as_bytes())
  } else {
    ber::tlv(0x18, format!("{year:04}{month:02}{day:02}{hour:02}{minute:02}{second:02}Z").as_bytes())
  }
}

/// A time as GeneralizedTime, whatever the year.
#[cfg(test)]
pub fn to_generalized(at: i64) -> Vec<u8> {
  let (year, month, day, hour, minute, second) = civil(at);
  ber::tlv(0x18, format!("{year:04}{month:02}{day:02}{hour:02}{minute:02}{second:02}Z").as_bytes())
}

/// ISO 8601 as the page writes it, with or without an offset: 2026-03-09T15:05:00+01:00.
pub fn from_iso(text: &str) -> Option<i64> {
  let text = text.trim().as_bytes();
  if text.len() < 19 || text[4] != b'-' || text[7] != b'-' || !matches!(text[10], b'T' | b't' | b' ') || text[13] != b':' || text[16] != b':' {
    return None;
  }
  let at = unix(digits(text, 0, 4)?, digits(text, 5, 2)?, digits(text, 8, 2)?, digits(text, 11, 2)?, digits(text, 14, 2)?, digits(text, 17, 2)?)?;
  let mut rest = 19;
  if text.get(rest) == Some(&b'.') {
    rest += 1 + text[rest + 1..].iter().take_while(|c| c.is_ascii_digit()).count();
  }
  Some(at - zone(&text[rest..])?)
}
