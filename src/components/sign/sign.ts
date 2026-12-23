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
  { value: "no-changes", label: "No changes allowed", about: "Any change made afterwards makes the certification invalid." },
  {
    value: "form-filling",
    label: "Filling in forms and signing",
    about: "Others may fill in form fields and add their signatures. Other changes make the certification invalid.",
  },
  {
    value: "form-filling-and-comments",
    label: "Filling in forms, signing and commenting",
    about: "As above, and comments may be added, changed or removed.",
  },
];

export const certifyName = (level: CertifyLevel) => CERTIFY_LEVELS.find((l) => l.value === level)!.label;

export const REASONS = [
  "I am the author of this document",
  "I approve this document",
  "I have reviewed this document",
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
      return `Another signature was added (field "${change.fieldName}")`;
    case "form":
      return change.fields.length ? `Form fields were filled in or changed: ${change.fields.join(", ")}` : "Form fields were filled in or changed";
    case "comments":
      return `${plural(change.count, "comment was", "comments were")} added or changed`;
    case "pages":
      return `Pages were changed: ${change.detail}`;
    case "other":
      return `Another change was made: ${change.detail}`;
  }
}

/** The kinds of change in a few words, such as "form filled in, comments added". */
function changeKinds(changes: SignedChange[]): string {
  const words: Record<SignedChange["kind"], string> = {
    signature: "another signature added",
    form: "form filled in",
    comments: "comments added",
    pages: "pages changed",
    other: "other changes",
  };
  return [...new Set(changes.map((c) => words[c.kind]))].join(", ");
}

const sentence = (text: string) => {
  const t = text.trim();
  return !t || /[.!?…]$/.test(t) ? t : t + ".";
};

const joined = (...parts: (string | false | undefined)[]) => parts.map((p) => (p ? sentence(p) : "")).filter(Boolean).join(" ");

const INVALID = "INVALID: the document was altered after signing";
const UNCONFIRMED = "Valid, but the signer's identity could not be confirmed";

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
  if (check === "checking") return { level: "unknown", headline: "Checking…", detail: "" };
  if (!check) return { level: "unknown", headline: "Not checked yet", detail: "" };
  if (check.error !== undefined) {
    return { level: "unknown", headline: `Could not be checked: ${check.error || "the signature could not be read"}`, detail: "" };
  }
  if (!check.intact) {
    return { level: "bad", headline: INVALID, detail: "The signed content does not match the signature." };
  }
  const changes = info.changesAfter;
  const later = !info.coversWholeFile || changes.length > 0;
  const changed = changes.length ? `Changed afterwards: ${changeKinds(changes)}` : later && "Something was added to the file after this signature";
  // Changes to pages are never permitted, whatever else was said.
  const pages = changes.find((c) => c.kind === "pages");
  if (later && (allowed?.ok === false || pages)) {
    const why = allowed?.ok === false ? allowed.why : pages && describeChange(pages);
    return { level: "bad", headline: INVALID, detail: joined(why, changed) };
  }
  if (check.trust === "revoked") {
    return { level: "bad", headline: "INVALID: the signer's certificate has been revoked", detail: joined(check.trustDetail, changed) };
  }
  const stamp = check.timestamp && !check.timestamp.intact && "The timestamp in the signature could not be verified, so the time is not proven";
  const unjudged =
    later && !allowed && changes.some((c) => c.kind !== "signature") && "Whether these changes were permitted was not judged";
  const detail = joined(check.trust !== "trusted" && check.trustDetail, changed, later && allowed?.why, unjudged, stamp);
  if (check.trust === "untrusted") return { level: "warn", headline: `${UNCONFIRMED} (certificate not trusted on this computer)`, detail };
  if (check.trust === "expired") {
    return { level: "warn", headline: "Valid, but the signer's certificate was not valid at the time of signing", detail };
  }
  if (check.trust === "unknown") return { level: "warn", headline: `${UNCONFIRMED} (trust could not be checked here)`, detail };
  if (later) {
    if (changes.length && changes.every((c) => c.kind === "signature")) {
      return { level: "ok", headline: "Valid: signed again afterwards, and nothing else was changed", detail };
    }
    const kinds = changeKinds(changes.filter((c) => c.kind !== "signature"));
    return { level: "warn", headline: `Valid, but the document was changed afterwards${kinds ? ` (${kinds})` : ""}`, detail };
  }
  if (stamp) return { level: "warn", headline: "Valid, but the timestamp could not be verified", detail };
  return { level: "ok", headline: "Valid: the document has not changed since this signature", detail };
}

/** One line for all the signatures: the worst of them wins. */
export function summary(verdicts: Verdict[]): { level: Level; headline: string } {
  const has = (level: Level) => verdicts.some((v) => v.level === level);
  if (!verdicts.length) return { level: "unknown", headline: "No signatures" };
  if (has("bad")) return { level: "bad", headline: "At least one signature is invalid" };
  if (has("unknown")) return { level: "unknown", headline: "Signed, but not every signature has been checked" };
  if (has("warn")) return { level: "warn", headline: "Signed, but at least one signature needs your attention" };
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
  if (!zone) return `${new Intl.DateTimeFormat(locale, style).format(at)} (no time zone given)`;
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
  return claimed ? `${formatWhen(claimed, locale)}, according to the signer's computer` : "No signing time given";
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
  return { tsa: true, message: rest || "The time authority did not answer." };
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
  if (!choice.identity) return "Choose a digital ID to sign with.";
  if (choice.visible && !look.image && !look.showName && !look.showDate && !look.showReason && !look.showLocation) {
    return "Choose at least one thing for the signature to show.";
  }
  if (choice.timestamp && !validTsaUrl(choice.tsaUrl)) {
    return "Enter the time authority's address, starting with https:// or http://, or turn the timestamp off.";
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
  identity.source === "store" ? "In this computer's certificate store" : "From a file opened this session";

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
  const long = "Use 64 characters or fewer";
  if (!form.name.trim()) errors.name = "Enter a name";
  else if (form.name.trim().length > 64) errors.name = long;
  if (form.organization.trim().length > 64) errors.organization = long;
  if (form.unit.trim().length > 64) errors.unit = long;
  const email = form.email.trim();
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) errors.email = "This does not look like an email address";
  const country = form.country.trim();
  if (country && !/^[a-z]{2}$/i.test(country)) errors.country = "A country code is two letters";
  if (!form.password) errors.password = "Enter a password to protect the file";
  if (form.confirm !== form.password) errors.confirm = "The two passwords differ";
  return errors;
}

export function passwordHint(password: string): string {
  if (!password) return "A few unrelated words make a strong password that is easy to remember.";
  if (password.length < 8) return "Short: a program could guess this quickly. 12 characters or more is much safer.";
  if (password.length < 12) return "Fair. 12 characters or more is safer.";
  return "A good length.";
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
