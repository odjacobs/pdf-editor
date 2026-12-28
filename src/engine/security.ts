/// Passwords and permissions: reading how a document is protected, and the
/// MuPDF save options that protect it or take the protection off.
///
/// What MuPDF 1.28 does with its save options (found by trying):
/// - Options are split at commas. A value in double quotes is taken as it
///   is, commas and all, with "" standing for one quote; so passwords are
///   always written quoted.
/// - With an owner password left empty, the user password opens the file with
///   user rights only. Acrobat gives full rights to the only password there
///   is, so an open password alone is written as both.
/// - For AES-128 the password is converted to PDFDocEncoding; characters
///   outside it are lost without an error. AES-256 takes UTF-8 as given (no
///   SASLprep normalisation).
/// - There is no option to leave the metadata unencrypted.
import type * as MuPDF from "mupdf";
import type { Permission, Permissions, SecurityInfo, SecuritySettings } from "./protect-types";

/** The bit of /P for each permission, counted from 1 (ISO 32000-1, Table 22). */
const BIT: Record<Permission, number> = {
  print: 3,
  edit: 4,
  copy: 5,
  annotate: 6,
  fillForms: 9,
  accessibility: 10,
  assemble: 11,
  printHigh: 12,
};
const NAMES = Object.keys(BIT) as Permission[];
/** Bits 7, 8 and 13 to 32 are always set; bits 1 and 2 never. */
const RESERVED = 0xfffff0c0;

const each = (allowed: (name: Permission) => boolean): Permissions =>
  Object.fromEntries(NAMES.map((name) => [name, allowed(name)])) as Permissions;

export const ALL_PERMISSIONS: Permissions = Object.freeze(each(() => true));

export const PERMISSION_LABELS: Record<Permission, string> = {
  print: "Print",
  printHigh: "Print at full quality",
  copy: "Copy text and images",
  edit: "Change the content of pages",
  annotate: "Add comments and fill in form fields",
  fillForms: "Fill in form fields and sign",
  assemble: "Insert, delete and rotate pages",
  accessibility: "Let screen readers read the text",
};

/** The signed 32-bit /P value. */
export function permissionBits(p: Permissions): number {
  return NAMES.reduce((bits, name) => (p[name] ? bits | (1 << (BIT[name] - 1)) : bits), RESERVED | 0);
}

/** The flags as set in a /P value, without the implications between them (see may). */
export function permissionsFromBits(bits: number): Permissions {
  return each((name) => (bits & (1 << (BIT[name] - 1))) !== 0);
}

/**
 * How the document is protected. `authenticated` is what authenticatePassword
 * returned (bit 2: user password, bit 4: permissions password), or undefined if
 * it was not called. `openPassword` is what needsPassword() said before that;
 * it need only be given when a document that opens without a password was
 * authenticated all the same, to get full rights.
 *
 * needsPassword() is not called here: after authenticating, it tries the empty
 * password again, which spoils the key of an AES-encrypted document so that
 * nothing more can be read from it.
 */
export function securityInfo(
  doc: MuPDF.PDFDocument,
  authenticated: number | undefined,
  openPassword: boolean = authenticated !== undefined,
): SecurityInfo {
  const encrypt = doc.getTrailer().get("Encrypt");
  if (!encrypt.isDictionary()) {
    return { encrypted: false, method: null, openPassword: false, fullAccess: true, permissions: { ...ALL_PERMISSIONS } };
  }
  const revision = encrypt.get("R").asNumber();
  const permissions = permissionsFromBits(encrypt.get("P").asNumber() | 0);
  if (revision === 2) {
    // Revision 2 has only the first four flags; each covers what was later split off it.
    permissions.fillForms = permissions.annotate;
    permissions.accessibility = permissions.copy;
    permissions.assemble = permissions.edit;
    permissions.printHigh = permissions.print;
  }
  return {
    encrypted: true,
    method: methodOf(encrypt),
    openPassword,
    fullAccess: ((authenticated ?? 0) & 4) !== 0,
    permissions,
  };
}

function methodOf(encrypt: MuPDF.PDFObject): string {
  const version = encrypt.get("V").asNumber();
  const length = encrypt.get("Length");
  const bits = version === 1 || !length.isNumber() ? 40 : length.asNumber();
  if (version === 1 || version === 2) return `RC4 ${bits}-bit`;
  if (version === 4 || version === 5) {
    const filter = encrypt.get("StmF");
    const cipher = filter.isName() ? encrypt.get("CF", filter.asName(), "CFM") : null;
    const name = cipher?.isName() ? cipher.asName() : "";
    if (name === "AESV3") return "AES 256-bit";
    if (name === "AESV2") return "AES 128-bit";
    if (name === "V2") return "RC4 128-bit";
  }
  return "Unknown method";
}

/** PDFDocEncoding where it agrees with Latin-1: what AES-128 passwords can hold. */
const LATIN1 = /^[\x20-\x7e\xa1-\xac\xae-\xff]*$/;

function passwordProblem(label: string, password: string, method: SecuritySettings["method"]): string | null {
  if (password.includes("\0")) return `The ${label} cannot contain a null character.`;
  if (method === "aes-256") {
    const bytes = encodeURIComponent(password).replace(/%../g, "_").length;
    return bytes > 127
      ? `The ${label} is too long. AES 256-bit accepts a maximum of 127 bytes of UTF-8. This password has ${bytes} bytes.`
      : null;
  }
  if (!LATIN1.test(password)) {
    return `The ${label} has characters that AES 128-bit cannot use. AES 128-bit accepts only Latin-1 (Western European) characters. For other characters, use AES 256-bit.`;
  }
  return password.length > 32 ? `The ${label} is too long. AES 128-bit accepts a maximum of 32 bytes of Latin-1.` : null;
}

/** What is wrong with the settings, in words; empty when nothing is. */
export function checkSettings(s: SecuritySettings): string[] {
  const open = s.openPassword ?? "";
  const owner = s.permissionsPassword ?? "";
  const withheld = NAMES.some((name) => !s.permissions[name]);
  const problems: string[] = [];
  if (!open && !owner && !withheld) problems.push("These settings give no protection. Type a password, or remove the protection.");
  if (withheld && !owner) problems.push("A permissions password is necessary to set a limit.");
  if (open && open === owner) problems.push("The open password and the permissions password must be different.");
  for (const [label, password] of [["open password", open], ["permissions password", owner]]) {
    const problem = passwordProblem(label, password, s.method);
    if (problem) problems.push(problem);
  }
  if (s.plainMetadata) problems.push("The program cannot keep the title and author readable without the password.");
  return problems;
}

const quoted = (value: string) => `"${value.replace(/"/g, '""')}"`;

/**
 * The part of MuPDF's save options that sets the protection; null removes it.
 * It takes effect only in a full save, not an incremental one. Throws on
 * settings that checkSettings finds fault with, since MuPDF would save some
 * of them with a password other than the one asked for.
 */
export function saveOptions(s: SecuritySettings | null): string {
  if (!s) return "encrypt=none";
  const problems = checkSettings(s);
  if (problems.length) throw new Error(problems.join(" "));
  const open = s.openPassword ?? "";
  const owner = s.permissionsPassword || open;
  return [
    `encrypt=${s.method}`,
    ...(open ? [`user-password=${quoted(open)}`] : []),
    `owner-password=${quoted(owner)}`,
    `permissions=${permissionBits(s.permissions)}`,
  ].join(",");
}

/** Whether the document may be used this way, as opened. */
export function may(info: SecurityInfo, permission: Permission): boolean {
  if (info.fullAccess) return true;
  const p = info.permissions;
  if (permission === "fillForms") return p.fillForms || p.annotate;
  if (permission === "assemble") return p.assemble || p.edit;
  if (permission === "printHigh") return p.print && p.printHigh;
  return p[permission];
}

export type EditKind = "content" | "comments" | "form-fill" | "form-design" | "pages" | "sign" | "copy" | "print";

export const NEEDS: Record<EditKind, Permission> = {
  content: "edit",
  comments: "annotate",
  "form-fill": "fillForms",
  // The specification also asks for annotate here; one permission is named.
  "form-design": "edit",
  pages: "assemble",
  sign: "fillForms",
  copy: "copy",
  print: "print",
};

export const needs = (kind: EditKind): Permission => NEEDS[kind];
