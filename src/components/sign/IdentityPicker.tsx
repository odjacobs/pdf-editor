import { Button } from "@astryxdesign/core/Button";
import { RadioList, RadioListItem } from "@astryxdesign/core/RadioList";
import type { Identity } from "../../engine/protect-types";
import { formatWhen, keptIn } from "./sign";
import "./sign.css";

export interface IdentityPickerProps {
  /** Null while they are being looked up. */
  identities: Identity[] | null;
  selected: string | null;
  onSelect: (id: string) => void;
  onOpenIdentity: () => void;
  onNewIdentity: () => void;
  onForgetIdentity?: (id: string) => void;
}

/** Choose which digital ID to sign with. */
export function IdentityPicker({ identities, selected, onSelect, onOpenIdentity, onNewIdentity, onForgetIdentity }: IdentityPickerProps) {
  const chosen = identities?.find((i) => i.id === selected);
  return (
    <div className="sign-stack">
      {identities === null ? (
        <p role="status">Looking for digital IDs…</p>
      ) : identities.length === 0 ? (
        <p>
          A digital ID is a certificate with a private key that only you hold; signing with it shows who signed and whether the
          document has changed since. You have none here yet: open one you were given as a .pfx file, or create your own.
        </p>
      ) : (
        <div className="sign-identities">
          <RadioList label="Digital ID" isLabelHidden value={selected ?? ""} onChange={onSelect}>
            {identities.map((i) => (
              <RadioListItem
                key={i.id}
                value={i.id}
                label={i.name}
                description={
                  <span className="sign-identity">
                    <span>Issued by: {i.issuer}</span>
                    <span>
                      Expires: {formatWhen(i.validTo)}. {keptIn(i)}.
                    </span>
                    {i.selfSigned && <span className="sign-badge">self-signed</span>}
                    {i.warnings.map((w) => (
                      <span key={w} className="sign-warning">
                        Warning: {w}
                      </span>
                    ))}
                  </span>
                }
              />
            ))}
          </RadioList>
        </div>
      )}
      <div className="sign-row">
        <Button label="Open a .pfx file…" onClick={onOpenIdentity} />
        <Button label="Create a new digital ID…" onClick={onNewIdentity} />
        {onForgetIdentity && chosen?.source === "file" && (
          <Button label="Forget this ID" variant="ghost" onClick={() => onForgetIdentity(chosen.id)} />
        )}
      </div>
    </div>
  );
}
