/// Types for protecting a document: passwords and permissions, redaction,
/// removing hidden information, and certificate signatures.
import type { Quad, Rect, Rgb } from "./types";

// ---- Passwords and permissions ---------------------------------------------

/** What a reader may be allowed to do with a protected document. */
export type Permission =
  /** Print at all. */
  | "print"
  /** Print at full quality (without it, printing is at low resolution). */
  | "printHigh"
  /** Copy text and pictures out. */
  | "copy"
  /** Change the pages' content. */
  | "edit"
  /** Add comments, and fill in form fields. */
  | "annotate"
  /** Fill in form fields and sign, even where commenting is not allowed. */
  | "fillForms"
  /** Insert, delete and rotate pages. */
  | "assemble"
  /** Read text out for screen readers. */
  | "accessibility";

export type Permissions = Record<Permission, boolean>;

/** How the open document is protected, as it was when opened or last saved. */
export interface SecurityInfo {
  encrypted: boolean;
  /** In words, such as "AES 256-bit"; null when not encrypted. */
  method: string | null;
  /** Whether a password is needed just to open it. */
  openPassword: boolean;
  /** Whether it was opened with full rights (no protection, or the permissions password given). Without them, `permissions` are enforced. */
  fullAccess: boolean;
  permissions: Permissions;
}

/** Protection to give the document when it is next saved. */
export interface SecuritySettings {
  /** Needed to open the document; empty or absent for none. */
  openPassword?: string;
  /** Needed to change these settings; required when any permission is withheld. */
  permissionsPassword?: string;
  permissions: Permissions;
  method: "aes-256" | "aes-128";
  /** Leave the title, author and other details readable by search tools without the password. */
  plainMetadata?: boolean;
}

// ---- Redaction -------------------------------------------------------------

/** How a redacted area looks once applied. */
export interface RedactLook {
  /** The colour the area is filled with; null leaves it empty (white paper shows). */
  fill: Rgb | null;
  /** Words written over the area, such as "REDACTED" or an exemption code; empty for none. */
  overlay: string;
  overlayColor: Rgb;
  /** Repeat the words to fill the area. */
  repeat: boolean;
}

/** An area marked for redaction, not yet applied: what is under it is still in the file. */
export interface RedactMark {
  id: number;
  page: number;
  /** The areas covered: one for a box, one a line for marked text. */
  quads: Quad[];
  bounds: Rect;
  look: RedactLook;
  /** The text under the mark, for lists; cut short. */
  text: string;
}

export interface NewRedactMark {
  page: number;
  quads: Quad[];
  look?: Partial<RedactLook>;
}

/** Something to look for and mark. */
export type RedactPattern =
  | { kind: "text"; text: string; matchCase?: boolean; wholeWord?: boolean }
  /** A regular expression, tried on each line of text. */
  | { kind: "regex"; source: string; matchCase?: boolean }
  | { kind: "email" }
  | { kind: "phone" }
  /** US social security numbers. */
  | { kind: "ssn" }
  /** Payment card numbers (13 to 19 digits that pass the Luhn check). */
  | { kind: "card" }
  | { kind: "date" };

export interface RedactHit {
  page: number;
  quads: Quad[];
  text: string;
  /** Index into the patterns asked for. */
  pattern: number;
  /** A little of the text around it, for a list. */
  context: string;
}

export interface RedactResult {
  /** Marks applied. */
  applied: number;
  /** Pages changed, counted from 0. */
  pages: number[];
  /** Things removed along with the content: comments, links and form fields that touched a redacted area. */
  alsoRemoved: { comments: number; links: number; fields: number };
}

// ---- Hidden information ----------------------------------------------------

export type HiddenKind =
  /** Title, author, subject, keywords, dates, producing program, and the XMP packet. */
  | "metadata"
  | "attachments"
  | "bookmarks"
  | "comments"
  /** Form fields are flattened: what they show stays, the fields go. */
  | "formFields"
  /** Text that is in the file but not shown: invisible (as behind a scan), or outside the page. */
  | "hiddenText"
  /** Layers that are switched off; and with them the means of switching layers at all. */
  | "hiddenLayers"
  /** JavaScript and other actions that run by themselves. */
  | "scripts"
  | "links"
  /** Small pictures of the pages stored in the file. */
  | "thumbnails"
  /** Earlier versions of the file kept inside it, objects no longer used, and private data of the programs that made it. */
  | "leftovers";

export interface HiddenItem {
  kind: HiddenKind;
  count: number;
  /** A few examples in words, such as "Author: J. Smith" or "budget.xlsx (48 KB)". */
  examples: string[];
  /** Pages it is on, counted from 0, where that means something; at most the first 50. */
  pages?: number[];
}

// ---- Certificate signatures ------------------------------------------------

/** What a certifying signature lets happen afterwards without becoming invalid. */
export type CertifyLevel = "no-changes" | "form-filling" | "form-filling-and-comments";

/** What the signature shows on the page. */
export interface SignatureLook {
  /** A picture of a handwritten signature (PNG or JPEG), drawn at the left or alone. */
  image?: Uint8Array;
  showName: boolean;
  showDate: boolean;
  showReason: boolean;
  showLocation: boolean;
  /** "Digitally signed by", "Date:", and so on, before each part. */
  showLabels: boolean;
}

export interface SignRequest {
  /** An empty signature field to sign, or a place to make one; `bounds` null for a signature that shows nothing on the page. */
  where: { page: number; field: number } | { page: number; bounds: Rect | null };
  /** As on the certificate (its common name). */
  signer: string;
  reason?: string;
  location?: string;
  contact?: string;
  look: SignatureLook;
  /** Make this a certifying signature (only the first signature of a document can be). */
  certify?: CertifyLevel;
  /** The time written in the signature, as an ISO 8601 string with offset. */
  date: string;
  /** Bytes to leave for the signature itself; more is needed with a timestamp and a long certificate chain. Default 16384. */
  reserve?: number;
}

/**
 * A document with room left for a signature: what is to be added to the
 * file as saved, and where the signature goes. The signature covers the
 * whole file but for the gap `contents`, into which it is then written as
 * hexadecimal digits (padded with zeros).
 */
export interface PreparedSignature {
  /** To add to the end of the saved file, starting at `offset` (the size of the file as saved). */
  tail: Uint8Array;
  offset: number;
  /** [0, start of the gap, end of the gap, bytes after it]: as /ByteRange. */
  byteRange: [number, number, number, number];
  /** Where the hexadecimal digits go, between the angle brackets, and how many there is room for. */
  contents: { offset: number; length: number };
  fieldName: string;
}

/** A signature in the document, as the file itself describes it. Whether it is valid is for the checker (native code) to say. */
export interface SignatureInfo {
  /** The signature field's widget; page -1 when the field is on no page. */
  page: number;
  field: number;
  fieldName: string;
  bounds: Rect | null;
  /** From the signature dictionary; any of them may be missing. */
  signer?: string;
  reason?: string;
  location?: string;
  contact?: string;
  /** ISO 8601, from /M: what the signer's computer said, not a proven time. */
  date?: string;
  /** Such as "adbe.pkcs7.detached", "ETSI.CAdES.detached", "ETSI.RFC3161" (a document timestamp). */
  subFilter: string;
  byteRange: [number, number, number, number] | null;
  /** The signature itself (DER), without the padding. */
  contents: Uint8Array;
  certify: CertifyLevel | null;
  /** Whether the signature covers the file up to its last byte as it now is. */
  coversWholeFile: boolean;
  /** What was done to the document after this signature, when it does not cover the whole file. */
  changesAfter: SignedChange[];
}

export type SignedChange =
  | { kind: "signature"; fieldName: string }
  | { kind: "form"; fields: string[] }
  | { kind: "comments"; count: number }
  /** Pages added, removed or their content changed: never allowed after signing. */
  | { kind: "pages"; detail: string }
  | { kind: "other"; detail: string };

/** A certificate with its private key, to sign with. */
export interface Identity {
  /** For this session only. */
  id: string;
  /** The certificate's common name. */
  name: string;
  /** Subject and issuer as text, such as "CN=Ada Lovelace, O=Example, C=GB". */
  subject: string;
  issuer: string;
  email?: string;
  /** Hexadecimal. */
  serial: string;
  /** ISO 8601. */
  validFrom: string;
  validTo: string;
  /** Where it is kept: the system's certificate store, or a .pfx/.p12 file opened this session. */
  source: "store" | "file";
  selfSigned: boolean;
  /** Reasons not to sign with it, in words: expired, not meant for signing, and so on. Empty when there are none. */
  warnings: string[];
}

export interface NewIdentity {
  name: string;
  organization?: string;
  unit?: string;
  email?: string;
  /** Two letters, such as "US". */
  country?: string;
  years: number;
  key: "rsa-2048" | "rsa-3072" | "p-256";
}

/** One certificate of a chain, for showing. */
export interface CertificateInfo {
  subject: string;
  issuer: string;
  serial: string;
  validFrom: string;
  validTo: string;
  /** SHA-256 of the certificate, hexadecimal. */
  fingerprint: string;
}

/** What checking a signature found. */
export interface SignatureCheck {
  /** Whether the signed bytes are as they were when signed (the digest matches and the signature over it verifies). */
  intact: boolean;
  /**
   * Whether the signer's certificate leads to an authority this computer
   * trusts: "trusted", "untrusted" (leads nowhere trusted, or self-signed),
   * "expired" (was not valid at the time of signing), "revoked", or
   * "unknown" (could not be checked here).
   */
  trust: "trusted" | "untrusted" | "expired" | "revoked" | "unknown";
  /** In words, why `trust` is what it is. */
  trustDetail: string;
  /** The signer's certificate first, then those above it as far as they are in the signature. */
  chain: CertificateInfo[];
  /** Such as "SHA-256 with RSA (2048 bits)". */
  algorithm: string;
  /** The signing time claimed inside the signature, if any (ISO 8601). */
  claimedTime?: string;
  /** A timestamp from a time authority inside the signature: a proven time. */
  timestamp?: { time: string; authority: string; intact: boolean };
  /** Anything else worth telling the user, in words. */
  notes: string[];
  /** Set when the signature could not be read at all; the other fields then say nothing. */
  error?: string;
}
