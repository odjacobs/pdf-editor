import { describe, expect, it } from "vitest";
import type { SignatureCheck, SignatureInfo, SignedChange } from "../src/engine/protect-types";
import {
  commonName,
  defaultLook,
  describeChange,
  formatWhen,
  groupFingerprint,
  identityErrors,
  newIdentity,
  pictureType,
  previewLines,
  signerName,
  signingError,
  signingTime,
  signProblem,
  summary,
  TSA_FAILED,
  validTsaUrl,
  verdict,
  type IdentityForm,
  type Verdict,
} from "../src/components/sign/sign";

const info = (more: Partial<SignatureInfo> = {}): SignatureInfo => ({
  page: 0,
  field: 1,
  fieldName: "Signature1",
  bounds: null,
  subFilter: "adbe.pkcs7.detached",
  byteRange: [0, 10, 20, 5],
  contents: new Uint8Array(3),
  certify: null,
  coversWholeFile: true,
  changesAfter: [],
  ...more,
});
const check = (more: Partial<SignatureCheck> = {}): SignatureCheck => ({
  intact: true,
  trust: "trusted",
  trustDetail: "Leads to a trusted authority",
  chain: [],
  algorithm: "SHA-256 with RSA (2048 bits)",
  notes: [],
  ...more,
});
const form: SignedChange = { kind: "form", fields: ["a"] };
const comments: SignedChange = { kind: "comments", count: 2 };
const another: SignedChange = { kind: "signature", fieldName: "Signature2" };
const pages: SignedChange = { kind: "pages", detail: "page 2 was removed" };
const later = (...changesAfter: SignedChange[]) => info({ coversWholeFile: false, changesAfter });
const yes = { ok: true, why: "These changes are permitted" };
const no = { ok: false, why: "The certification allows no changes" };
const INVALID = "NOT VALID: the document changed after the signature";
const brokenStamp = { time: "2026-01-02T03:04:05Z", authority: "TSA", intact: false };

describe("verdict", () => {
  const is = (v: Verdict, level: Verdict["level"], headline: string) => expect([v.level, v.headline]).toEqual([level, headline]);

  it("says when there is nothing to judge yet", () => {
    is(verdict(info(), undefined, yes), "unknown", "Not validated");
    is(verdict(info(), null), "unknown", "Not validated");
    is(verdict(info(), "checking", no), "unknown", "Validation in progress");
    is(verdict(info(), check({ error: "bad DER", intact: false }), yes), "unknown", "The program cannot validate the signature: bad DER");
    is(verdict(info(), check({ error: "" })), "unknown", "The program cannot validate the signature: it cannot read the signature");
  });

  it("is valid when nothing changed", () => {
    is(verdict(info(), check(), yes), "ok", "Valid: the document did not change after this signature");
    is(verdict(info(), check()), "ok", "Valid: the document did not change after this signature");
  });

  it("is invalid for altered bytes, whatever else holds", () => {
    for (const trust of ["trusted", "untrusted", "expired", "revoked", "unknown"] as const) {
      is(verdict(info(), check({ intact: false, trust }), yes), "bad", INVALID);
    }
  });

  it("is invalid for changes that are not permitted", () => {
    const v = verdict(later(comments), check({ trust: "untrusted" }), no);
    is(v, "bad", INVALID);
    expect(v.detail).toContain(no.why);
    // Pages may never change, judged or not.
    for (const allowed of [undefined, yes]) is(verdict(later(pages), check(), allowed), "bad", INVALID);
  });

  it("is invalid for a revoked certificate", () => {
    is(verdict(info(), check({ trust: "revoked" })), "bad", "NOT VALID: the issuer revoked the signer's certificate");
  });

  it("is not moved by a refusal when the signature covers the whole file", () => {
    expect(verdict(info(), check(), no).level).toBe("ok");
  });

  it("tells apart the ways an identity is not confirmed", () => {
    const head = "Valid, but the program cannot make sure of the signer's identity";
    is(verdict(info(), check({ trust: "untrusted" })), "warn", head + " (this computer does not trust the certificate)");
    is(verdict(info(), check({ trust: "unknown" })), "warn", head + " (the program cannot examine trust here)");
    is(verdict(info(), check({ trust: "expired" })), "warn", "Valid, but the signer's certificate was not valid at the signature time");
    const v = verdict(later(form), check({ trust: "untrusted", trustDetail: "Self-signed" }), yes);
    expect(v.detail).toContain("Self-signed.");
    expect(v.detail).toContain("form changes");
  });

  it("names permitted changes", () => {
    is(verdict(later(form, comments), check(), yes), "warn", "Valid, but the document changed after this signature (form changes, comment changes)");
    is(verdict(later(another, form), check(), yes), "warn", "Valid, but the document changed after this signature (form changes)");
    is(verdict(later(another), check(), yes), "ok", "Valid: a later signature is the only change");
    is(verdict(later(), check(), yes), "warn", "Valid, but the document changed after this signature");
  });

  it("says when changes were not judged", () => {
    expect(verdict(later(form), check()).detail).toContain("did not examine");
    expect(verdict(later(form), check(), yes).detail).not.toContain("did not examine");
  });

  it("does not pass over a broken timestamp", () => {
    is(verdict(info(), check({ timestamp: brokenStamp })), "warn", "Valid, but the program cannot validate the timestamp");
    expect(verdict(info(), check({ trust: "untrusted", timestamp: brokenStamp })).detail).toContain("timestamp");
  });
});

describe("summary", () => {
  const v = (level: Verdict["level"]): Verdict => ({ level, headline: "", detail: "" });
  it("takes the worst", () => {
    expect(summary([v("ok"), v("ok")])).toEqual({ level: "ok", headline: "Signed and all signatures are valid" });
    expect(summary([v("ok"), v("warn")]).level).toBe("warn");
    expect(summary([v("warn"), v("unknown")]).level).toBe("unknown");
    expect(summary([v("unknown"), v("bad"), v("ok")]).level).toBe("bad");
    expect(summary([]).level).toBe("unknown");
  });
});

describe("words", () => {
  it("describes changes", () => {
    expect(describeChange(form)).toBe("New or changed form field values: a");
    expect(describeChange({ kind: "comments", count: 1 })).toBe("1 new or changed comment");
    expect(describeChange(comments)).toBe("2 new or changed comments");
    expect(describeChange(another)).toContain("Signature2");
    expect(describeChange(pages)).toBe("Page changes: page 2 was removed");
    expect(describeChange({ kind: "other", detail: "x" })).toContain("x");
  });

  it("keeps the offset a time was written with", () => {
    const east = formatWhen("2026-03-01T23:30:00+05:30", "en-GB");
    expect(east).toContain("23:30:00");
    expect(east).toContain("(UTC+05:30)");
    expect(east).toContain("1 Mar 2026");
    expect(formatWhen("2026-03-01T01:00:00-08:00", "en-GB")).toMatch(/1 Mar 2026.*01:00:00.*\(UTC-08:00\)/);
    expect(formatWhen("2026-03-01T12:00:00Z", "en-GB")).toMatch(/12:00:00 \(UTC\)$/);
    expect(formatWhen("2026-03-01T12:00:00", "en-GB")).toContain("no time zone");
    expect(formatWhen("yesterday")).toBe("yesterday");
  });

  it("prefers a proven time and marks a claimed one", () => {
    const stamped = check({ timestamp: { ...brokenStamp, intact: true }, claimedTime: "2025-01-01T00:00:00Z" });
    expect(signingTime(info(), stamped, "en-GB")).toMatch(/2026.*from a timestamp by TSA/);
    expect(signingTime(info(), check({ timestamp: brokenStamp, claimedTime: "2025-01-01T00:00:00Z" }), "en-GB")).toMatch(/2025.*signer's computer/);
    expect(signingTime(info({ date: "2024-01-01T00:00:00Z" }), null, "en-GB")).toMatch(/2024.*signer's computer/);
    expect(signingTime(info(), null)).toBe("No signature time");
  });

  it("names the signer from the certificate first", () => {
    const cert = { subject: "CN=Lovelace\\, Ada, O=Example", issuer: "", serial: "", validFrom: "", validTo: "", fingerprint: "" };
    expect(signerName(info({ signer: "Someone" }), check({ chain: [cert] }))).toBe("Lovelace, Ada");
    expect(signerName(info({ signer: "Someone" }), null)).toBe("Someone");
    expect(signerName(info(), null)).toBe("Unknown signer");
    expect(commonName("O=Example")).toBe("O=Example");
  });

  it("groups fingerprints in fours", () => {
    expect(groupFingerprint("ab:cd:ef:01:2")).toBe("ABCD EF01 2");
    expect(groupFingerprint("")).toBe("");
  });
});

describe("signing choices", () => {
  it("takes only web addresses for a time authority", () => {
    for (const ok of ["http://tsa.example.com", " https://tsa.example.com/path?x=1 ", "http://127.0.0.1:3000"]) expect(validTsaUrl(ok)).toBe(true);
    for (const bad of ["", "tsa.example.com", "ftp://x", "https://", "https:///x", "http://a b", "file:///c"]) expect(validTsaUrl(bad)).toBe(false);
  });

  it("recognises the time authority's failure", () => {
    expect(signingError(`${TSA_FAILED}: no answer`)).toEqual({ tsa: true, message: "no answer" });
    expect(signingError(TSA_FAILED).message).toBeTruthy();
    expect(signingError("Wrong PIN")).toEqual({ tsa: false, message: "Wrong PIN" });
  });

  it("says why signing cannot start", () => {
    const ready = { identity: "1", look: defaultLook(), visible: true, timestamp: false, tsaUrl: "" };
    expect(signProblem(ready)).toBeNull();
    expect(signProblem({ ...ready, identity: null })).toContain("digital ID");
    expect(signProblem({ ...ready, timestamp: true })).toContain("address");
    const nothing = { showName: false, showDate: false, showReason: false, showLocation: false, showLabels: true };
    expect(signProblem({ ...ready, look: nothing })).toContain("to show");
    expect(signProblem({ ...ready, look: nothing, visible: false })).toBeNull();
    expect(signProblem({ ...ready, look: { ...nothing, image: new Uint8Array(1) } })).toBeNull();
  });

  it("shows only what is asked for and filled in", () => {
    const values = { name: "Ada", date: "today", reason: "", location: "London" };
    expect(previewLines(defaultLook(), values)).toEqual(["Digitally signed by Ada", "Date: today"]);
    expect(previewLines({ ...defaultLook(), showLabels: false, showLocation: true }, values)).toEqual(["Ada", "today", "London"]);
  });

  it("knows PNG and JPEG by their first bytes", () => {
    expect(pictureType(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toBe("image/png");
    expect(pictureType(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]))).toBe("image/jpeg");
    expect(pictureType(new Uint8Array([0x47, 0x49, 0x46]))).toBeNull();
  });
});

describe("a new digital ID", () => {
  const filled: IdentityForm = {
    name: " Ada ",
    organization: "",
    unit: "",
    email: "",
    country: "gb",
    years: 3,
    key: "rsa-2048",
    password: "secret",
    confirm: "secret",
  };

  it("needs a name and two passwords that agree", () => {
    expect(identityErrors(filled)).toEqual({});
    expect(Object.keys(identityErrors({ ...filled, name: "", password: "", confirm: "x" }))).toEqual(["name", "password", "confirm"]);
    expect(Object.keys(identityErrors({ ...filled, email: "ada", country: "GBR" }))).toEqual(["email", "country"]);
  });

  it("leaves empty parts out and never carries the password", () => {
    expect(newIdentity(filled)).toEqual({ name: "Ada", country: "GB", years: 3, key: "rsa-2048" });
  });
});
