import { useId, useRef, useState } from "react";
import { Button } from "@astryxdesign/core/Button";
import { CheckboxInput } from "@astryxdesign/core/CheckboxInput";
import { Dialog, DialogHeader } from "@astryxdesign/core/Dialog";
import { RadioList, RadioListItem } from "@astryxdesign/core/RadioList";
import { Selector } from "@astryxdesign/core/Selector";
import { TextInput } from "@astryxdesign/core/TextInput";
import type { CertifyLevel, Identity, SignatureLook } from "../../engine/protect-types";
import { Frame } from "../organize/fields";
import { IdentityPicker } from "./IdentityPicker";
import { SignaturePreview } from "./SignaturePreview";
import { CERTIFY_LEVELS, defaultLook, formatWhen, pictureType, REASONS, signingError, signProblem, validTsaUrl } from "./sign";
import "./sign.css";

export interface SignChoice {
  identity: string;
  reason: string;
  location: string;
  contact: string;
  look: SignatureLook;
  certify: CertifyLevel | null;
  tsaUrl: string | null;
  remember: boolean;
}

export interface SignDialogProps {
  open: boolean;
  /** Null while they are being looked up. */
  identities: Identity[] | null;
  /** False in the browser build, where signing is not possible. */
  available: boolean;
  /** An empty field, a new place on a page, or nothing shown on any page. */
  where: "field" | "new" | "invisible";
  /** Certifying is only offered for a document's first signature. */
  firstSignature: boolean;
  defaults?: { reason?: string; location?: string; tsaUrl?: string; look?: SignatureLook };
  onOpenIdentity: () => void;
  onNewIdentity: () => void;
  onForgetIdentity?: (id: string) => void;
  onSign: (choice: SignChoice) => void;
  busy?: boolean;
  /** Why signing failed; one starting with TSA_FAILED offers to go on without a timestamp. */
  error?: string | null;
  onClose: () => void;
}

/** Choose a digital ID and what the signature says, and sign. */
export function SignDialog(props: SignDialogProps) {
  if (!props.open) return null;
  if (props.available) return <Sign {...props} />;
  return (
    <Dialog isOpen purpose="form" width={480} maxHeight="90vh" onOpenChange={(open) => !open && props.onClose()}>
      <div className="modal-body">
        <DialogHeader title="Sign with a digital ID" />
        <p>To sign with a digital ID, use the desktop program. You cannot do this in the browser.</p>
        <div className="modal-buttons">
          <Button label="Close" variant="primary" onClick={props.onClose} />
        </div>
      </div>
    </Dialog>
  );
}

const OWN_WORDS = "own";

function Sign({
  identities,
  where,
  firstSignature,
  defaults,
  onOpenIdentity,
  onNewIdentity,
  onForgetIdentity,
  onSign,
  busy,
  error,
  onClose,
}: SignDialogProps) {
  const [picked, setPicked] = useState<string | null>(null);
  const [known, setKnown] = useState<string[] | null>(null);
  const [reason, setReason] = useState(defaults?.reason ?? "");
  const [location, setLocation] = useState(defaults?.location ?? "");
  const [contact, setContact] = useState("");
  const [look, setLook] = useState<SignatureLook>(() => defaults?.look ?? defaultLook());
  const [certifying, setCertifying] = useState(false);
  const [level, setLevel] = useState<CertifyLevel>("form-filling");
  // Only the address the user had remembered is ever filled in.
  const [timestamp, setTimestamp] = useState(!!defaults?.tsaUrl);
  const [tsaUrl, setTsaUrl] = useState(defaults?.tsaUrl ?? "");
  const [remember, setRemember] = useState(!!defaults);
  const [pictureError, setPictureError] = useState<string | null>(null);
  const [date] = useState(() => formatWhen(localIso(new Date())));
  const file = useRef<HTMLInputElement>(null);
  const id = useId();

  // An identity opened or made while the dialog is up is the one wanted; so is the only one there is.
  if (identities && (!known || identities.map((i) => i.id).join("\n") !== known.join("\n"))) {
    const added = known ? identities.find((i) => !known.includes(i.id)) : undefined;
    if (added) setPicked(added.id);
    else if (!known && identities.length === 1) setPicked(identities[0].id);
    setKnown(identities.map((i) => i.id));
  }
  const identity = identities?.find((i) => i.id === picked) ?? null;

  const visible = where !== "invisible";
  const problem = signProblem({ identity: identity?.id ?? null, look, visible, timestamp, tsaUrl });
  const failure = error ? signingError(error) : null;
  const show = (patch: Partial<SignatureLook>) => setLook((l) => ({ ...l, ...patch }));

  const choice = (stamped: boolean): SignChoice => ({
    identity: identity!.id,
    reason: reason.trim(),
    location: location.trim(),
    contact: contact.trim(),
    look,
    certify: firstSignature && certifying ? level : null,
    tsaUrl: stamped ? tsaUrl.trim() : null,
    remember,
  });

  const choosePicture = async (chosen: File | undefined) => {
    if (!chosen) return;
    try {
      const bytes = new Uint8Array(await chosen.arrayBuffer());
      if (!pictureType(bytes)) return setPictureError("That file is not a PNG or JPEG image.");
      setPictureError(null);
      show({ image: bytes });
    } catch {
      setPictureError("The program cannot read the image.");
    }
  };

  return (
    <Frame
      title="Sign with a digital ID"
      width={640}
      action={busy ? "Signature in progress" : "Sign"}
      valid={!busy && !problem}
      onSubmit={() => onSign(choice(timestamp))}
      onCancel={onClose}
    >
      <div className="sign-scroll">
        <section className="sign-stack" aria-labelledby={`${id}-id`}>
          <h3 id={`${id}-id`}>Digital ID</h3>
          <IdentityPicker
            identities={identities}
            selected={identity?.id ?? null}
            onSelect={setPicked}
            onOpenIdentity={onOpenIdentity}
            onNewIdentity={onNewIdentity}
            onForgetIdentity={onForgetIdentity}
          />
        </section>

        <section className="sign-stack" aria-labelledby={`${id}-details`}>
          <h3 id={`${id}-details`}>Details</h3>
          <TextInput label="Reason" value={reason} onChange={setReason} />
          <Selector
            label="Common reasons"
            options={[{ value: OWN_WORDS, label: "Custom reason" }, ...REASONS.map((r) => ({ value: r, label: r }))]}
            value={REASONS.includes(reason) ? reason : OWN_WORDS}
            onChange={(v) => setReason(v === OWN_WORDS ? "" : String(v))}
          />
          <div className="sign-pair">
            <TextInput label="Location" value={location} onChange={setLocation} />
            <TextInput label="Contact" value={contact} onChange={setContact} />
          </div>
        </section>

        {visible ? (
          <section className="sign-stack" aria-labelledby={`${id}-look`}>
            <h3 id={`${id}-look`}>Appearance</h3>
            <div className="sign-pair">
              <fieldset className="sign-group">
                <legend>Show on the signature</legend>
                <CheckboxInput label="Name" value={look.showName} onChange={(showName) => show({ showName })} />
                <CheckboxInput label="Date" value={look.showDate} onChange={(showDate) => show({ showDate })} />
                <CheckboxInput label="Reason" value={look.showReason} onChange={(showReason) => show({ showReason })} />
                <CheckboxInput label="Location" value={look.showLocation} onChange={(showLocation) => show({ showLocation })} />
                <CheckboxInput
                  label="Labels"
                  description={'Words such as "Digitally signed by" and "Date:"'}
                  value={look.showLabels}
                  onChange={(showLabels) => show({ showLabels })}
                />
              </fieldset>
              <SignaturePreview look={look} name={identity?.name ?? "Your name"} date={date} reason={reason} location={location} />
            </div>
            <div className="sign-row">
              <input
                ref={file}
                type="file"
                accept="image/png,image/jpeg"
                hidden
                onChange={(e) => {
                  void choosePicture(e.target.files?.[0]);
                  e.target.value = "";
                }}
              />
              <Button label="Select an image of your signature…" onClick={() => file.current?.click()} />
              {look.image && <Button label="Remove image" variant="ghost" onClick={() => show({ image: undefined })} />}
            </div>
            {pictureError && (
              <p className="sign-error" role="alert">
                {pictureError}
              </p>
            )}
          </section>
        ) : (
          <p>This signature will not show on a page.</p>
        )}

        {firstSignature && (
          <section className="sign-stack" aria-label="Certification">
            <CheckboxInput
              label="Certify the document"
              description="As the author, select the changes that other people can make. These changes keep your signature valid."
              value={certifying}
              onChange={setCertifying}
            />
            {certifying && (
              <RadioList label="Changes that users can make after certification" value={level} onChange={(v) => setLevel(v as CertifyLevel)}>
                {CERTIFY_LEVELS.map((l) => (
                  <RadioListItem key={l.value} value={l.value} label={l.label} description={l.about} />
                ))}
              </RadioList>
            )}
          </section>
        )}

        <section className="sign-stack" aria-label="Timestamp">
          <CheckboxInput label="Add a trusted timestamp" value={timestamp} onChange={setTimestamp} />
          <p>
            A timestamp authority confirms the signature time. Then the time does not depend on the clock of your computer.
            The program connects to the authority when you sign. It sends only a fingerprint of the signature, not the
            document.
          </p>
          {timestamp && (
            <TextInput
              label="Address of the timestamp authority"
              type="url"
              value={tsaUrl}
              autoComplete="off"
              hasSpellCheck={false}
              onChange={setTsaUrl}
              status={tsaUrl && !validTsaUrl(tsaUrl) ? { type: "error", message: "Type an address that starts with https:// or http://" } : undefined}
            />
          )}
        </section>

        <CheckboxInput label="Remember these settings" value={remember} onChange={setRemember} />
      </div>

      <p>The program saves the document when you sign it.</p>
      {failure && (
        <div className="sign-failure" role="alert">
          <strong>The program cannot sign the document</strong>
          <span>{failure.message}</span>
          {failure.tsa && (
            <Button
              label="Sign without a timestamp"
              isDisabled={busy || !identity}
              onClick={() => onSign(choice(false))}
            />
          )}
        </div>
      )}
      {problem && (
        <p className="sign-problem" role="status">
          {problem}
        </p>
      )}
    </Frame>
  );
}

/** The time now, as ISO 8601 with this computer's UTC offset. */
function localIso(now: Date): string {
  const offset = -now.getTimezoneOffset();
  const two = (n: number) => String(Math.floor(Math.abs(n))).padStart(2, "0");
  const local = new Date(now.getTime() + offset * 60_000).toISOString().slice(0, 19);
  return `${local}${offset < 0 ? "-" : "+"}${two(offset / 60)}:${two(offset % 60)}`;
}
