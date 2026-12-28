/** What the signature dialogs and panel work out, kept apart from how it is drawn. */
import type {
  CertifyLevel,
  Identity,
  NewIdentity,
  SignatureCheck,
  SignatureInfo,
  SignatureLook,
  SignedChange,
} from "../../engine/protect-types";

/** An error from signing that starts with this came from the time authority. */
export const TSA_FAILED = "TSA_FAILED";

export type Level = "ok" | "warn" | "bad" | "unknown";

export interface Verdict {
  level: Level;
  headline: string;
  detail: string;
}

/** Whether what was done to the document after a signature is permitted, as the engine judged it. */
export interface Allowed {
  ok: boolean;
  why: string;
}

export const CERTIFY_LEVELS: { value: CertifyLevel; label: string; about: string }[] = [
  { value: "no-changes", label: "No changes", about: "Any later change makes the certification not valid." },
  {
    value: "form-filling",
    label: "Fill in forms and sign",
    about: "Other people can fill in form fields and add their signatures. Other changes make the certification not valid.",
  },
  {
    value: "form-filling-and-comments",
    label: "Fill in forms, sign and add comments",
    about: "The same as above. Other people can also add, change or delete comments.",
  },
];

export const certifyName = (level: CertifyLevel) => CERTIFY_LEVELS.find((l) => l.value === level)!.label;

export const REASONS = [
  "I am the author of this document",
  "I approve this document",
  "I reviewed this document",
  "I agree to the terms",
];

export const defaultLook = (): SignatureLook => ({
  showName: true,
  showDate: true,
  showReason: true,
  showLocation: false,
  showLabels: true,
});

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

export function describeChange(change: SignedChange): string {
  switch (change.kind) {
    case "signature":
      return `New signature (field "${change.fieldName}")`;
    case "form":
      return change.fields.length ? `New or changed form field values: ${change.fields.join(", ")}` : "New or changed form field values";
    case "comments":
      return `${plural(change.count, "new or changed comment", "new or changed comments")}`;
    case "pages":
      return `Page changes: ${change.detail}`;
    case "other":
      return `Other change: ${change.detail}`;
  }
}

/** The kinds of change in a few words, such as "form filled in, comments added". */
function changeKinds(changes: SignedChange[]): string {
  const words: Record<SignedChange["kind"], string> = {
    signature: "new signature",
    form: "form changes",
    comments: "comment changes",
    pages: "page changes",
    other: "other changes",
  };
  return [...new Set(changes.map((c) => words[c.kind]))].join(", ");
}

const sentence = (text: string) => {
  const t = text.trim();
  return !t || /[.!?…]$/.test(t) ? t : t + ".";
};

const joined = (...parts: (string | false | undefined)[]) => parts.map((p) => (p ? sentence(p) : "")).filter(Boolean).join(" ");

const INVALID = "NOT VALID: the document changed after the signature";
const UNCONFIRMED = "Valid, but the program cannot make sure of the signer's identity";

/**
 * What to say about one signature. The worst of what was found decides:
 * altered or forbidden changes, then revocation, then who the signer is,
 * then changes that are permitted.
 */
export function verdict(
  info: SignatureInfo,
  check: SignatureCheck | "checking" | null | undefined,
  allowed?: Allowed,
): Verdict {
  if (check === "checking") return { level: "unknown", headline: "Validation in progress", detail: "" };
  if (!check) return { level: "unknown", headline: "Not validated", detail: "" };
  if (check.error !== undefined) {
    return { level: "unknown", headline: `The program cannot validate the signature: ${check.error || "it cannot read the signature"}`, detail: "" };
  }
  if (!check.intact) {
    return { level: "bad", headline: INVALID, detail: "The signed content does not match the signature." };
  }
  const changes = info.changesAfter;
  const later = !info.coversWholeFile || changes.length > 0;
  const changed = changes.length ? `Later changes: ${changeKinds(changes)}` : later && "The file has new content after this signature";
  // Changes to pages are never permitted, whatever else was said.
  const pages = changes.find((c) => c.kind === "pages");
  if (later && (allowed?.ok === false || pages)) {
    const why = allowed?.ok === false ? allowed.why : pages && describeChange(pages);
    return { level: "bad", headline: INVALID, detail: joined(why, changed) };
  }
  if (check.trust === "revoked") {
    return { level: "bad", headline: "NOT VALID: the issuer revoked the signer's certificate", detail: joined(check.trustDetail, changed) };
  }
  const stamp = check.timestamp && !check.timestamp.intact && "The program cannot validate the timestamp in the signature. The time is not proven";
  const unjudged =
    later && !allowed && changes.some((c) => c.kind !== "signature") && "The program did not examine if the signature lets these changes occur";
  const detail = joined(check.trust !== "trusted" && check.trustDetail, changed, later && allowed?.why, unjudged, stamp);
  if (check.trust === "untrusted") return { level: "warn", headline: `${UNCONFIRMED} (this computer does not trust the certificate)`, detail };
  if (check.trust === "expired") {
    return { level: "warn", headline: "Valid, but the signer's certificate was not valid at the signature time", detail };
  }
  if (check.trust === "unknown") return { level: "warn", headline: `${UNCONFIRMED} (the program cannot examine trust here)`, detail };
  if (later) {
    if (changes.length && changes.every((c) => c.kind === "signature")) {
      return { level: "ok", headline: "Valid: a later signature is the only change", detail };
    }
    const kinds = changeKinds(changes.filter((c) => c.kind !== "signature"));
    return { level: "warn", headline: `Valid, but the document changed after this signature${kinds ? ` (${kinds})` : ""}`, detail };
  }
  if (stamp) return { level: "warn", headline: "Valid, but the program cannot validate the timestamp", detail };
  return { level: "ok", headline: "Valid: the document did not change after this signature", detail };
}

/** One line for all the signatures: the worst of them wins. */
export function summary(verdicts: Verdict[]): { level: Level; headline: string } {
  const has = (level: Level) => verdicts.some((v) => v.level === level);
  if (!verdicts.length) return { level: "unknown", headline: "No signatures" };
  if (has("bad")) return { level: "bad", headline: "At least one signature is not valid" };
  if (has("unknown")) return { level: "unknown", headline: "Signed, but the program did not validate all signatures" };
  if (has("warn")) return { level: "warn", headline: "Signed, but at least one signature has a warning" };
  return { level: "ok", headline: "Signed and all signatures are valid" };
}

/**
 * A time in the user's language, on the clock of whoever wrote it: the UTC
 * offset in the text is kept and shown. Text that is not a time is returned as it is.
 */
export function formatWhen(iso: string, locale?: string): string {
  const at = Date.parse(iso);
  if (!Number.isFinite(at)) return iso;
  const zone = /(?:Z|([+-])(\d\d):?(\d\d))$/i.exec(iso);
  const style: Intl.DateTimeFormatOptions = { dateStyle: "medium", timeStyle: "medium" };
  if (!zone) return `${new Intl.DateTimeFormat(locale, style).format(at)} (no time zone)`;
  const [, sign, hours, minutes] = zone;
  const offset = sign ? (sign === "-" ? -1 : 1) * (Number(hours) * 60 + Number(minutes)) : 0;
  const shown = new Intl.DateTimeFormat(locale, { ...style, timeZone: "UTC" }).format(at + offset * 60_000);
  return `${shown} (${sign ? `UTC${sign}${hours}:${minutes}` : "UTC"})`;
}

/** The time of a signature, and how much it is worth. */
export function signingTime(info: SignatureInfo, check: SignatureCheck | null | undefined, locale?: string): string {
  const usable = check && check.error === undefined ? check : null;
  const stamp = usable?.intact ? usable.timestamp : undefined;
  if (stamp?.intact) return `${formatWhen(stamp.time, locale)}, from a timestamp by ${stamp.authority}`;
  const claimed = usable?.claimedTime ?? info.date;
  return claimed ? `${formatWhen(claimed, locale)}, from the clock of the signer's computer` : "No signature time";
}

/** The common name in a subject such as "CN=Ada Lovelace, O=Example". */
export function commonName(subject: string): string {
  const found = /(?:^|,)\s*CN=((?:\\.|[^,\\])*)/i.exec(subject);
  return found ? found[1].replace(/\\(.)/g, "$1").trim() : subject;
}

/** Who signed: as the certificate names them, or else as the file says. */
export function signerName(info: SignatureInfo, check: SignatureCheck | null | undefined): string {
  const subject = check && check.error === undefined ? check.chain[0]?.subject : undefined;
  return (subject ? commonName(subject) : info.signer) || "Unknown signer";
}

/** A fingerprint in capitals, in groups of four. */
export const groupFingerprint = (hex: string) =>
  (hex.replace(/[^0-9a-f]/gi, "").toUpperCase().match(/.{1,4}/g) ?? []).join(" ");

export function validTsaUrl(text: string): boolean {
  const t = text.trim();
  if (!/^https?:\/\/[^/\\]/i.test(t) || /\s/.test(t)) return false;
  try {
    return !!new URL(t).hostname;
  } catch {
    return false;
  }
}

/** An error from signing, without the marker, and whether it was the time authority's. */
export function signingError(error: string): { tsa: boolean; message: string } {
  if (!error.startsWith(TSA_FAILED)) return { tsa: false, message: error };
  const rest = error.slice(TSA_FAILED.length).replace(/^[\s:]+/, "");
  return { tsa: true, message: rest || "The timestamp authority did not answer." };
}

/** Why "Sign" cannot be pressed yet, or null when it can. */
export function signProblem(choice: {
  identity: string | null;
  look: SignatureLook;
  visible: boolean;
  timestamp: boolean;
  tsaUrl: string;
}): string | null {
  const { look } = choice;
  if (!choice.identity) return "Select a digital ID.";
  if (choice.visible && !look.image && !look.showName && !look.showDate && !look.showReason && !look.showLocation) {
    return "Select at least one option for the signature to show.";
  }
  if (choice.timestamp && !validTsaUrl(choice.tsaUrl)) {
    return "Type the address of the timestamp authority (https:// or http://), or turn off the timestamp.";
  }
  return null;
}

/** The lines of text a signature shows, for the preview. */
export function previewLines(look: SignatureLook, values: { name: string; date: string; reason: string; location: string }): string[] {
  const parts: [boolean, string, string][] = [
    [look.showName, "Digitally signed by", values.name],
    [look.showDate, "Date:", values.date],
    [look.showReason, "Reason:", values.reason],
    [look.showLocation, "Location:", values.location],
  ];
  return parts
    .filter(([show, , value]) => show && value.trim())
    .map(([, label, value]) => (look.showLabels ? `${label} ${value.trim()}` : value.trim()));
}

/** Whether the bytes begin as a PNG or a JPEG does. */
export function pictureType(bytes: Uint8Array): "image/png" | "image/jpeg" | null {
  const starts = (...head: number[]) => head.every((b, i) => bytes[i] === b);
  if (starts(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return "image/png";
  return starts(0xff, 0xd8, 0xff) ? "image/jpeg" : null;
}

/** Where an identity is kept, in words. */
export const keptIn = (identity: Identity) =>
  identity.source === "store" ? "In the certificate store of this computer" : "From a file that you opened in this session";

export interface IdentityForm {
  name: string;
  organization: string;
  unit: string;
  email: string;
  country: string;
  years: number;
  key: NewIdentity["key"];
  password: string;
  confirm: string;
}

export type IdentityErrors = Partial<Record<"name" | "organization" | "unit" | "email" | "country" | "password" | "confirm", string>>;

export function identityErrors(form: IdentityForm): IdentityErrors {
  const errors: IdentityErrors = {};
  // X.509 allows these names 64 characters.
  const long = "Use a maximum of 64 characters";
  if (!form.name.trim()) errors.name = "Type a name";
  else if (form.name.trim().length > 64) errors.name = long;
  if (form.organization.trim().length > 64) errors.organization = long;
  if (form.unit.trim().length > 64) errors.unit = long;
  const email = form.email.trim();
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) errors.email = "This email address is not correct";
  const country = form.country.trim();
  if (country && !/^[a-z]{2}$/i.test(country)) errors.country = "A country code has two letters";
  if (!form.password) errors.password = "Type a password to protect the file";
  if (form.confirm !== form.password) errors.confirm = "The two passwords are not the same";
  return errors;
}

export function passwordHint(password: string): string {
  if (!password) return "Use some unrelated words. They make a strong password that you can remember.";
  if (password.length < 8) return "Short: a program can guess this quickly. Use 12 characters or more.";
  if (password.length < 12) return "Fair. 12 characters or more is safer.";
  return "Good length.";
}

/** What to ask for, from what was typed; empty parts are left out. */
export function newIdentity(form: IdentityForm): NewIdentity {
  const given = (text: string) => text.trim() || undefined;
  return {
    name: form.name.trim(),
    organization: given(form.organization),
    unit: given(form.unit),
    email: given(form.email),
    country: given(form.country)?.toUpperCase(),
    years: form.years,
    key: form.key,
  };
}
