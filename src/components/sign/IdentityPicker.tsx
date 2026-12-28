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
        <p role="status">Search for digital IDs in progress</p>
      ) : identities.length === 0 ? (
        <p>
          A digital ID is a certificate with a private key that only you have. A signature with it shows who signed. It also
          shows if the document changed later. There is no digital ID here. Open a .pfx file that you received, or create a
          new digital ID.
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
          <Button label="Remove this ID" variant="ghost" onClick={() => onForgetIdentity(chosen.id)} />
        )}
      </div>
    </div>
  );
}
