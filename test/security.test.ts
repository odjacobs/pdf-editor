import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { Permission, Permissions, SecuritySettings } from "../src/engine/protect-types";
import {
  ALL_PERMISSIONS,
  checkSettings,
  may,
  needs,
  PERMISSION_LABELS,
  permissionBits,
  permissionsFromBits,
  saveOptions,
  securityInfo,
} from "../src/engine/security";
import { fixture, mupdf, validatePdf } from "./helpers";

const NAMES = Object.keys(PERMISSION_LABELS) as Permission[];
const fromMask = (mask: number) => Object.fromEntries(NAMES.map((n, i) => [n, (mask & (1 << i)) !== 0])) as Permissions;
const NONE = fromMask(0);
const METHODS = [["aes-256", "AES 256-bit"], ["aes-128", "AES 128-bit"]] as const;
const SECRET = "SecretTitleNotToBeRead";

const load = (bytes: Uint8Array) => mupdf.Document.openDocument(bytes, "application/pdf").asPDF()!;

/** Save as the engine would: a full save with these protection options. */
function save(options: string, source: Uint8Array = fixture("sample.pdf"), password?: string): Uint8Array {
  const doc = load(source);
  if (password !== undefined) doc.authenticatePassword(password);
  doc.setMetaData("info:Title", SECRET);
  const bytes = doc.saveToBuffer("garbage=4,compress=yes,objstms=yes," + options).asUint8Array().slice();
  doc.destroy();
  return bytes;
}

/** Open as the engine would, and say what was found. */
function open(bytes: Uint8Array, password?: string) {
  const doc = load(bytes);
  const needed = doc.needsPassword();
  const authenticated = password === undefined ? undefined : doc.authenticatePassword(password);
  const info = securityInfo(doc, authenticated, needed);
  // The text must still be readable after asking.
  const text = !needed || authenticated ? doc.loadPage(0).toStructuredText("").asText() : "";
  doc.destroy();
  return { needed, authenticated, info, text };
}

const qpdf = (() => {
  const programs = process.env.ProgramFiles;
  const installed = programs && fs.existsSync(programs)
    ? fs.readdirSync(programs).filter((d) => /^qpdf/i.test(d)).map((d) => path.join(programs, d, "bin", "qpdf.exe"))
    : [];
  return ["qpdf", ...installed].find((exe) => spawnSync(exe, ["--version"]).status === 0) ?? null;
})();

function showEncryption(bytes: Uint8Array, password: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pdfed-sec-"));
  const file = path.join(dir, "e.pdf");
  fs.writeFileSync(file, bytes);
  const run = spawnSync(qpdf!, ["--password=" + password, "--show-encryption", file], { encoding: "utf8" });
  fs.rmSync(dir, { recursive: true });
  expect(run.status, run.stderr).toBe(0);
  return run.stdout;
}

describe("permission bits", () => {
  it("round-trip every combination, with the reserved bits set", () => {
    for (let mask = 0; mask < 256; mask++) {
      const bits = permissionBits(fromMask(mask));
      expect(bits | 0).toBe(bits);
      expect(bits & 3).toBe(0);
      expect(bits >>> 0 & 0xfffff0c0).toBe(0xfffff0c0 | 0);
      expect(permissionsFromBits(bits)).toEqual(fromMask(mask));
    }
    expect(permissionBits(ALL_PERMISSIONS)).toBe(-4);
    expect(permissionBits(NONE)).toBe(-3904);
  });
});

describe("may and needs", () => {
  const info = (permissions: Partial<Permissions>) => ({
    encrypted: true, method: "AES 256-bit", openPassword: false, fullAccess: false, permissions: { ...NONE, ...permissions },
  });

  it("follows the implications between permissions", () => {
    expect(may(info({ annotate: true }), "fillForms")).toBe(true);
    expect(may(info({ fillForms: true }), "annotate")).toBe(false);
    expect(may(info({ printHigh: true }), "printHigh")).toBe(false);
    expect(may(info({ print: true, printHigh: true }), "printHigh")).toBe(true);
    expect(may(info({ edit: true }), "assemble")).toBe(true);
    for (const name of NAMES) expect(may({ ...info({}), fullAccess: true }, name)).toBe(true);
  });

  it("names a permission for each kind of edit", () => {
    expect(needs("content")).toBe("edit");
    expect(needs("pages")).toBe("assemble");
    expect(needs("sign")).toBe("fillForms");
  });
});

describe("checkSettings", () => {
  const settings = (more: Partial<SecuritySettings>): SecuritySettings => ({ permissions: ALL_PERMISSIONS, method: "aes-256", ...more });

  it("accepts sound settings", () => {
    expect(checkSettings(settings({ openPassword: "a" }))).toEqual([]);
    expect(checkSettings(settings({ permissionsPassword: "b", permissions: NONE }))).toEqual([]);
    expect(checkSettings(settings({ openPassword: "x".repeat(127) }))).toEqual([]);
    expect(checkSettings(settings({ openPassword: "é".repeat(32), method: "aes-128" }))).toEqual([]);
  });

  it.each<[string, Partial<SecuritySettings>, RegExp]>([
    ["nothing to protect", {}, /give no protection/],
    ["no permissions password", { openPassword: "a", permissions: NONE }, /permissions password is necessary/],
    ["equal passwords", { openPassword: "a", permissionsPassword: "a" }, /must be different/],
    ["too long for AES-256", { openPassword: "é".repeat(64) }, /127 bytes of UTF-8/],
    ["too long for AES-128", { openPassword: "x".repeat(33), method: "aes-128" }, /32 bytes/],
    ["beyond Latin-1", { openPassword: "€", method: "aes-128" }, /Latin-1/],
    ["a null character", { openPassword: "a\0b" }, /null/],
    ["plain metadata", { openPassword: "a", plainMetadata: true }, /cannot keep the title and author readable/],
  ])("refuses %s", (_, more, expected) => {
    expect(checkSettings(settings(more)).join(" ")).toMatch(expected);
    expect(() => saveOptions(settings(more))).toThrow(expected);
  });
});

describe.each(METHODS)("saving with %s", (method, words) => {
  const permissions: Permissions = { ...NONE, print: true, fillForms: true };
  const check = (bytes: Uint8Array, password: string) => {
    expect(validatePdf(bytes, password).text[0]).toContain("Sample page 1");
  };

  it("an open password only: it gives full rights", () => {
    const bytes = save(saveOptions({ method, openPassword: "open", permissions: ALL_PERMISSIONS }));
    expect(open(bytes)).toMatchObject({ needed: true, info: { encrypted: true, method: words, openPassword: true } });
    expect(open(bytes, "wrong").authenticated).toBe(0);
    const got = open(bytes, "open");
    expect(got.authenticated).toBe(6);
    expect(got.info).toEqual({ encrypted: true, method: words, openPassword: true, fullAccess: true, permissions: ALL_PERMISSIONS });
    expect(got.text).toContain("Sample page 1");
    check(bytes, "open");
  });

  it("a permissions password only: opens restricted", () => {
    const bytes = save(saveOptions({ method, permissionsPassword: "own", permissions }));
    const plain = open(bytes);
    expect(plain.needed).toBe(false);
    expect(plain.info).toEqual({ encrypted: true, method: words, openPassword: false, fullAccess: false, permissions });
    expect(plain.text).toContain("Sample page 1");
    expect(NAMES.filter((n) => may(plain.info, n)).sort()).toEqual(["fillForms", "print"]);
    const owner = open(bytes, "own");
    expect(owner.info).toMatchObject({ openPassword: false, fullAccess: true });
    for (const name of NAMES) expect(may(owner.info, name)).toBe(true);
    check(bytes, "");
  });

  it("both: each password gives its own rights", () => {
    const bytes = save(saveOptions({ method, openPassword: "open", permissionsPassword: "own", permissions }));
    expect(open(bytes).needed).toBe(true);
    const user = open(bytes, "open");
    expect(user.authenticated).toBe(2);
    expect(user.info).toEqual({ encrypted: true, method: words, openPassword: true, fullAccess: false, permissions });
    expect(may(user.info, "copy")).toBe(false);
    expect(may(user.info, "print")).toBe(true);
    expect(user.text).toContain("Sample page 1");
    const owner = open(bytes, "own");
    expect(owner.authenticated).toBe(4);
    expect(owner.info.fullAccess).toBe(true);
    expect(may(owner.info, "copy")).toBe(true);
    check(bytes, "open");
    check(bytes, "own");
  });

  it("leaves no text readable in the file", () => {
    const has = (options: string) => Buffer.from(save("decompress=yes," + options)).includes(SECRET);
    expect(has("encrypt=none")).toBe(true);
    expect(has(saveOptions({ method, openPassword: "open", permissions: ALL_PERMISSIONS }))).toBe(false);
  });

  // Commas and quotes mean something in MuPDF's option string.
  const awkward = ["a,b", "a=b", " a b ", '"quoted"', 'say "a,b=c",', '"', ",", "permissions=-4", "a\\b"];
  const beyondAscii = method === "aes-256" ? ["é€ 日本 🔑", '"'.repeat(127)] : ["éàüÿ£", ",".repeat(32)];

  it.each([...awkward, ...beyondAscii])("takes the password %j exactly", (password) => {
    for (const settings of [
      { method, openPassword: password, permissionsPassword: "own", permissions: NONE },
      { method, openPassword: "open", permissionsPassword: password, permissions: NONE },
    ]) {
      const bytes = save(saveOptions(settings));
      expect(open(bytes, settings.openPassword).authenticated).toBe(2);
      expect(open(bytes, settings.permissionsPassword).authenticated).toBe(4);
      expect(open(bytes, password.slice(1)).authenticated).toBe(0);
      expect(open(bytes, settings.openPassword).info.permissions).toEqual(NONE);
    }
    const bytes = save(saveOptions({ method, openPassword: password, permissions: ALL_PERMISSIONS }));
    check(bytes, password);
  });

  it.skipIf(!qpdf)("writes the permission flags qpdf reads", () => {
    const lines: [string, (p: Permissions) => boolean][] = [
      ["extract for accessibility", (p) => p.accessibility],
      ["extract for any purpose", (p) => p.copy],
      ["print low resolution", (p) => p.print],
      ["print high resolution", (p) => p.print && p.printHigh],
      ["modify document assembly", (p) => p.assemble],
      ["modify forms", (p) => p.fillForms],
      ["modify annotations", (p) => p.annotate],
      ["modify other", (p) => p.edit],
    ];
    for (const p of [NONE, ...NAMES.map((_, i) => fromMask(1 << i)), fromMask(0b11)]) {
      const shown = showEncryption(save(saveOptions({ method, permissionsPassword: "own", permissions: p })), "own");
      expect(shown).toContain("P = " + permissionBits(p));
      expect(shown).toContain(method === "aes-256" ? "AESv3" : "AESv2");
      for (const [line, allowed] of lines) expect(shown).toContain(`${line}: ${allowed(p) ? "" : "not "}allowed`);
    }
  });
});

describe("securityInfo", () => {
  it("says an unprotected document is free to use", () => {
    expect(open(fixture("sample.pdf")).info).toEqual({
      encrypted: false, method: null, openPassword: false, fullAccess: true, permissions: ALL_PERMISSIONS,
    });
  });

  it.each([["rc4-40", "RC4 40-bit"], ["rc4-128", "RC4 128-bit"]])("names %s", (option, words) => {
    const bytes = save(`encrypt=${option},user-password=u,owner-password=o,permissions=${permissionBits(NONE)}`);
    expect(open(bytes, "u").info).toMatchObject({ method: words, fullAccess: false });
  });
});

describe("changing and removing protection", () => {
  it("removes it from locked.pdf", () => {
    const locked = fixture("locked.pdf");
    expect(open(locked).needed).toBe(true);
    const bytes = save(saveOptions(null), locked, "test");
    expect(open(bytes)).toMatchObject({ needed: false, info: { encrypted: false } });
    expect(validatePdf(bytes).pages).toBe(validatePdf(locked, "test").pages);
  });

  it("replaces the passwords of a protected file", () => {
    const first = save(saveOptions({ method: "aes-256", openPassword: "old", permissions: ALL_PERMISSIONS }));
    const next = save(saveOptions({ method: "aes-128", openPassword: "new", permissions: ALL_PERMISSIONS }), first, "old");
    expect(open(next, "old").authenticated).toBe(0);
    expect(open(next, "new").info).toMatchObject({ method: "AES 128-bit", fullAccess: true });
    expect(validatePdf(next, "new").text[0]).toContain("Sample page 1");
  });
});
